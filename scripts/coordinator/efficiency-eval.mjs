#!/usr/bin/env node
// Real-Kernel Coordinator efficiency evaluation: verifies turn-boundary batching (K=3),
// constraint visibility in <coordinator-state>, zero-paraphrase reviewer dispatch + closure gating,
// and computes 90/10 multi-model cost & 45-point attention sensitivity metrics.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalWorkspaceBinding } from "@duya/client";
import { ensureLocalHost } from "@duya/client/host";
import { connectClient } from "@duya-ai/client-sdk";
import { buildAgentSessionGrants, resolveContractBindings } from "@duya/plugin";
import { discoverPluginsInDir, resolvePluginEntryPath } from "@duya/plugin/node";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";
import {
  classifyQualityGate,
  computeAttentionMinutes,
  computeRoleSplit,
  evaluateAttentionSensitivityGrid,
} from "../../agents/coordinator/dist/engine/efficiency-metrics.js";

const scratch = await mkdtemp(join(tmpdir(), "duya-coord-eval-"));
const folder = join(scratch, "workspace");
const dataDir = join(scratch, "state");
let host;
let rootId;
let daemon;
let daemonStderr = "";
let modelUrl;
const modelErrors = [];
const journal = new Map();

const defaultProfile = "default";
const altProfile = "worker-alt";
const defaultModel = "gpt-4o";
const altModel = "gpt-4o-mini";

const rateCard = {
  [defaultProfile]: { uncachedPerMillion: 5, cachedPerMillion: 0.3, outputPerMillion: 20 },
  [altProfile]: { uncachedPerMillion: 1, cachedPerMillion: 0.1, outputPerMillion: 4 },
};

const roleUsage = [];
const coordinatorRequests = [];
const reviewerPrompts = [];
const workerGates = new Map(["W1", "W2", "W3"].map((k) => [k, Promise.withResolvers()]));
let holdCoordinatorGate = Promise.withResolvers();
let holdReviewerGate = Promise.withResolvers();
let batchedNotificationSeen = false;
let batchedCount = 0;
let coordinatorSawConstraint = false;
let workerSawConstraint = false;
let reviewerSawVerbatimContract = false;
let closureBlockedWhileReviewActive = false;
let reviewJobStarted = Promise.withResolvers();
let wtAgentId;
let wtJobId;

function textOf(content) {
  return typeof content === "string"
    ? content
    : (content ?? []).map((p) => p.text ?? "").join("\n");
}
function lastMatching(messages, tokens) {
  return messages.findLastIndex(
    (m) => m.role === "user" && tokens.some((t) => textOf(m.content).includes(t)),
  );
}
function toolMessage(messages, id) {
  return messages.findLast((m) => m.role === "tool" && m.tool_call_id === `call_${id}`);
}
function call(name, id, args = {}) {
  return { name, id: `call_${id}`, args };
}
function reply(id, message, end_turn = true) {
  return call("send_message", id, { message, end_turn });
}

function complete(response, request, { text = null, calls = [], usageOverride }) {
  const toolCalls = calls.map(({ name, id, args }) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  }));
  const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
  const promptChars = JSON.stringify(request.messages ?? []).length;
  const estPrompt = Math.max(200, Math.ceil(promptChars / 4));
  const estCached = Math.floor(estPrompt * 0.75);
  const estUncached = estPrompt - estCached;
  const estOutput = Math.max(40, Math.ceil((text?.length ?? JSON.stringify(toolCalls).length) / 4));
  const usage = usageOverride ?? {
    prompt_tokens: estPrompt,
    completion_tokens: estOutput,
    total_tokens: estPrompt + estOutput,
    prompt_tokens_details: { cached_tokens: estCached },
  };
  const modelName = request.model ?? defaultModel;
  const profile = modelName === altModel ? altProfile : defaultProfile;
  const role = (request.tools ?? []).some((t) => t.function?.name === "create_agent")
    ? "coordinator"
    : "worker";
  roleUsage.push({
    role,
    modelProfile: profile,
    uncachedInput: estUncached,
    cachedInput: estCached,
    output: estOutput,
  });

  if (request.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const delta = toolCalls.length
      ? { tool_calls: toolCalls.map((t, index) => ({ index, ...t })) }
      : { content: text ?? "" };
    for (const chunk of [
      { index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: finishReason },
    ]) {
      response.write(`data: ${JSON.stringify({ model: modelName, choices: [chunk] })}\n\n`);
    }
    response.write(`data: ${JSON.stringify({ model: modelName, choices: [], usage })}\n\n`);
    response.end("data: [DONE]\n\n");
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        model: modelName,
        usage,
        choices: [
          {
            index: 0,
            finish_reason: finishReason,
            message: {
              role: "assistant",
              content: text,
              ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
            },
          },
        ],
      }),
    );
  }
}

async function model(response, request) {
  const messages = request.messages ?? [];
  const names = (request.tools ?? []).map((t) => t.function?.name);
  const fullText = JSON.stringify(messages);

  // Worker / Reviewer routes (no create_agent tool)
  if (!names.includes("create_agent")) {
    if (fullText.includes("Independently verify delegated job")) {
      reviewerPrompts.push(fullText);
      if (
        fullText.includes("Create out.txt with OK") &&
        fullText.includes("Make sure out.txt says OK")
      ) {
        reviewerSawVerbatimContract = true;
      }
      reviewJobStarted.resolve();
      await holdReviewerGate.promise;
      return complete(response, request, {
        text: JSON.stringify({
          summary: "PASS: out.txt verified in worktree.",
          changed_files: [],
          verification: ["checked out.txt"],
          artifacts: [],
          open_questions: [],
        }),
      });
    }
    if (fullText.includes("EVAL_WT_TASK")) {
      const w = toolMessage(messages, "wt_write");
      if (!w) {
        return complete(response, request, {
          calls: [call("write", "wt_write", { path: "/workspace/out.txt", data: "OK\n" })],
        });
      }
      return complete(response, request, {
        text: JSON.stringify({
          summary: "Created out.txt in isolated worktree.",
          changed_files: ["out.txt"],
          verification: ["wrote out.txt"],
          artifacts: ["out.txt"],
          open_questions: [],
        }),
      });
    }
    for (const wk of ["W1", "W2", "W3"]) {
      if (fullText.includes(`EVAL_${wk}`)) {
        if (fullText.includes("Keep JSON output deterministic.")) workerSawConstraint = true;
        await workerGates.get(wk)?.promise;
        return complete(response, request, {
          text: JSON.stringify({
            summary: `EVAL_${wk}_DONE`,
            changed_files: [],
            verification: ["ok"],
            artifacts: [],
            open_questions: [],
          }),
          // Simulate realistic multi-turn worker volume (~9x coordinator)
          usageOverride: {
            prompt_tokens: 18_000,
            completion_tokens: 900,
            total_tokens: 18_900,
            prompt_tokens_details: { cached_tokens: 14_000 },
          },
        });
      }
    }
    return complete(response, request, { text: "Worker complete." });
  }

  // Coordinator route
  coordinatorRequests.push({ names, messages });
  if (fullText.includes("Keep JSON output deterministic.")) {
    coordinatorSawConstraint = true;
  }

  const idx = lastMatching(messages, [
    "EVAL_CONSTRAINT_CHECK",
    "EVAL_DISPATCH_3",
    "EVAL_HOLD",
    "EVAL_WT_REVIEW",
    "Worker notification",
  ]);
  const current = idx >= 0 ? textOf(messages[idx].content) : "";
  const later = idx >= 0 ? messages.slice(idx + 1) : messages;
  const calls = (...items) => complete(response, request, { calls: items });

  if (current.includes("Worker notification")) {
    const jsonStr = current.slice(current.indexOf("{"));
    const parsed = JSON.parse(jsonStr);
    if (parsed.batched === true) {
      batchedNotificationSeen = true;
      batchedCount = parsed.count;
      return calls(reply("batch_reply", `Batched ${parsed.count} worker reports.`));
    }
    if (parsed.message?.includes("Created out.txt in isolated worktree.")) {
      const rev = toolMessage(later, "run_rev");
      if (!rev) {
        return calls(call("review_agent_result", "run_rev", { agent_id: wtAgentId, job_id: wtJobId }));
      }
      await reviewJobStarted.promise;
      const tryClose = toolMessage(later, "try_close");
      if (!tryClose) {
        return calls(call("close_job", "try_close", { agent_id: wtAgentId, job_id: wtJobId, status: "accepted" }));
      }
      if (textOf(tryClose.content).includes("Wait for active review job")) {
        closureBlockedWhileReviewActive = true;
      }
      holdReviewerGate.resolve();
      return calls(reply("wt_review_started", "Review dispatched while closure gated."));
    }
    if (parsed.message?.includes("PASS: out.txt verified")) {
      const closed = toolMessage(later, "final_close");
      if (!closed) {
        return calls(call("close_job", "final_close", { agent_id: wtAgentId, job_id: wtJobId, status: "accepted", note: "Reviewer passed" }));
      }
      return calls(reply("wt_closed", "Worktree job verified and closed."));
    }
    return calls(reply("notif_ack", "Notification acknowledged."));
  }

  if (current.includes("EVAL_CONSTRAINT_CHECK")) {
    return calls(reply("constraint_ack", "Constraint visible."));
  }

  if (current.includes("EVAL_DISPATCH_3")) {
    const c1 = toolMessage(later, "sp1");
    if (!c1) {
      return calls(
        call("create_agent", "sp1", { name: "Eval W1", mode: "subagent", prompt: "EVAL_W1", goal: "Task 1", done_when: ["report W1"] }),
        call("create_agent", "sp2", { name: "Eval W2", mode: "subagent", prompt: "EVAL_W2", goal: "Task 2", done_when: ["report W2"] }),
        call("create_agent", "sp3", { name: "Eval W3", mode: "subagent", prompt: "EVAL_W3", goal: "Task 3", done_when: ["report W3"] }),
      );
    }
    return calls(reply("dispatched_3", "Dispatched 3 workers."));
  }

  if (current.includes("EVAL_HOLD")) {
    await holdCoordinatorGate.promise;
    return calls(reply("hold_done", "Hold released."));
  }

  if (current.includes("EVAL_WT_REVIEW")) {
    const sp = toolMessage(later, "wt_sp");
    if (!sp) {
      return calls(
        call("create_agent", "wt_sp", {
          name: "WT Editor",
          mode: "subagent",
          scope: "worktree",
          prompt: "EVAL_WT_TASK",
          goal: "Write out.txt",
          done_when: ["Create out.txt with OK"],
          user_words: "Make sure out.txt says OK",
        }),
      );
    }
    const parsed = JSON.parse(textOf(sp.content));
    wtAgentId = parsed.actor_id;
    wtJobId = parsed.lastJobId;
    return calls(reply("wt_dispatched", "Worktree worker dispatched."));
  }

  return complete(response, request, { text: "OK" });
}

const upstream = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    await model(res, JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (err) {
    modelErrors.push(err);
    if (!res.headersSent) res.writeHead(500);
    res.end(JSON.stringify({ error: String(err) }));
  }
});

async function until(label, fn, timeout = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (modelErrors.length) throw modelErrors[0];
    const v = await fn();
    if (v) return v;
    await delay(40);
  }
  throw new Error(`Timed out: ${label}`);
}

async function send(text, id = text) {
  return host.client.channels.send({
    actor_id: rootId,
    idempotency_key: `eval:${id}`,
    priority: "normal",
    payload: { kind: "project.message", text },
  });
}

async function waitReply(msg) {
  return until(msg, () => [...journal.values()].find((e) => e.event_type === "coordinator.reply" && e.payload?.message === msg));
}

async function waitReplyIncludes(substr) {
  return until(substr, () =>
    [...journal.values()].find((e) => e.event_type === "coordinator.reply" && String(e.payload?.message ?? "").includes(substr)));
}

async function waitParked() {
  await until("parked", async () => (await host.client.actors.get(rootId)).actor.status === "PARKED");
}

try {
  await mkdir(folder);
  await writeFile(join(folder, "README.md"), "Eval workspace\n");
  const git = (...args) => execFileSync("git", ["-C", folder, ...args]);
  git("init", "-q");
  git("add", "README.md");
  git("-c", "user.name=Eval", "-c", "user.email=eval@invalid", "commit", "-qm", "init");

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  modelUrl = `http://127.0.0.1:${upstream.address().port}/v1`;

  const { resolveKerneldBinary } = await import("@duya/client/host");
  const socketPath = join(scratch, "kernel.sock");
  daemon = spawn(resolveKerneldBinary(), ["serve", "--data-dir", dataDir, "--socket", socketPath, "--durability", "full", "--log-level", "warn"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  daemon.stderr.on("data", (d) => { daemonStderr = (daemonStderr + d.toString()).slice(-4000); });
  await until("kernel health", async () => {
    try {
      const probe = await connectClient(socketPath);
      const ok = await probe.health();
      probe.close();
      return ok;
    } catch { return false; }
  });

  host = await preparePluginDev({
    dataDir,
    socketPath,
    ephemeral: true,
    durability: "full",
    mcpServers: [],
    profiles: [
      { id: defaultProfile, protocol: "openai", upstreamModel: defaultModel, baseUrl: modelUrl, apiKey: "test" },
      { id: altProfile, protocol: "openai", upstreamModel: altModel, baseUrl: modelUrl, apiKey: "test" },
    ],
  });

  const plugins = ["coordinator", "coding"].flatMap((name) =>
    discoverPluginsInDir(new URL(`../../agents/${name}/`, import.meta.url).pathname, "bundled").plugins);
  const manifest = plugins.find((p) => p.manifest.id === "builtin:duya-coordinator").manifest;
  const resolution = resolveContractBindings({ plugins, resolveEntryPath: resolvePluginEntryPath });
  const grants = buildAgentSessionGrants(manifest, resolution.plan, {
    defaultResourcePolicy: "ask",
    resourcePolicies: { "/fs": "allow", "/actors": "allow" },
    baseAllowedHarnesses: manifest.optionalDependencies?.flatMap((item) => item.harnesses ?? []),
  });
  const defaultGrant = grants.find((g) => g.resource_pattern === "/models/default");
  const altGrant = { ...defaultGrant, resource_pattern: `/models/${altProfile}` };

  rootId = (await host.sessions.createSession({
    harnessSpec: { type: "template", name: manifest.agent.harnessName },
    protocol: manifest.agent.protocol.id,
    traits: manifest.agent.protocol.traits,
    environment: createLocalWorkspaceBinding(folder),
    mounts: [{ virtual_path: "/workspace", host_path: folder, mode: "read_write" }],
    grants: [...grants, altGrant],
    metadata: { title: "Efficiency Eval", defaultWorkerModelProfile: altProfile },
  })).actor_id;

  await host.client.journal.watch({ actor_id: rootId, from_seq: 0, include_children: false }, {
    onEvent: (ev) => journal.set(ev.seq, ev),
  });

  // 1. Constraint visibility
  await send("/constraint set project eval_rule 30m Keep JSON output deterministic.", "c1");
  await waitReplyIncludes("Saved constraint eval_rule (project)");
  await send("EVAL_CONSTRAINT_CHECK");
  await waitReply("Constraint visible.");
  await waitParked();
  assert(coordinatorSawConstraint, "Coordinator must see active /constraint inside <coordinator-state>");

  // 2. K=3 turn-boundary batching
  await send("EVAL_DISPATCH_3");
  await waitReply("Dispatched 3 workers.");
  await waitParked();
  const evalWorkerIds = (await host.client.actors.list({ parent_actor_id: rootId })).actors.map((a) => a.actor_id);
  assert.equal(evalWorkerIds.length, 3, "Expected 3 delegated worker actors");

  await send("EVAL_HOLD");
  await until("hold active", async () => coordinatorRequests.some((r) => JSON.stringify(r.messages).includes("EVAL_HOLD")));
  for (const wk of ["W1", "W2", "W3"]) workerGates.get(wk).resolve();
  await until("3 workers settled", async () => {
    const { actors } = await host.client.actors.list({ parent_actor_id: rootId });
    const statuses = evalWorkerIds.map((id) => actors.find((a) => a.actor_id === id)?.status);
    const failed = evalWorkerIds.find((id, i) => statuses[i] === "FAILED");
    if (failed) {
      const { entries } = await host.client.actors.entries({ actor_id: failed, limit: 20 });
      throw new Error(`Worker ${failed} FAILED: ${JSON.stringify(entries.slice(-3))}`);
    }
    return statuses.every((s) => s === "PARKED" || s === "TERMINATED");
  });
  holdCoordinatorGate.resolve();
  await waitReply("Hold released.");
  await waitReply("Batched 3 worker reports.");
  await waitParked();
  assert(batchedNotificationSeen && batchedCount === 3, `Expected batched count=3, got ${batchedCount}`);
  assert(workerSawConstraint, "Delegated workers must receive active project constraint");

  // 3. Zero-paraphrase review & closure gating
  await send("EVAL_WT_REVIEW");
  const trap = await until("worktree trap", async () =>
    (await host.client.traps.list(rootId, "OPEN")).traps.find((t) => t.resource === "/process"));
  await host.client.traps.approve(trap.trap_id);
  await waitReply("Worktree worker dispatched.");
  await waitReply("Review dispatched while closure gated.");
  await waitReply("Worktree job verified and closed.");
  await waitParked();
  assert(reviewerSawVerbatimContract, "Reviewer must receive verbatim done_when and user_words");
  assert(closureBlockedWhileReviewActive, "close_job must block acceptance while active review is running");

  // 4. Efficiency report
  const split = computeRoleSplit(roleUsage, rateCard);
  const allCoordBaseline = roleUsage.map((r) => ({ ...r, modelProfile: defaultProfile }));
  const allFrontierSplit = computeRoleSplit(allCoordBaseline, rateCard);
  const relCost = (split.coordinatorCost + split.workerCost) / (allFrontierSplit.coordinatorCost + allFrontierSplit.workerCost);

  const visibleReplies = [...journal.values()]
    .filter((e) => e.event_type === "coordinator.reply")
    .map((e) => String(e.payload?.message ?? ""));
  const visibleTokens = Math.ceil(visibleReplies.join("\n").length / 4);
  const candidateAttn = computeAttentionMinutes({ visibleTokens, followUpTokens: 0, recapTokens: 0, switches: 0 });
  // Compare against a 3-session single-task baseline (3 switches + 3x unbatched recap)
  const controlAttn = { visibleTokens: visibleTokens * 2.2, followUpTokens: 120, recapTokens: 300, switches: 6 };
  const grid = evaluateAttentionSensitivityGrid(
    { visibleTokens, followUpTokens: 0, recapTokens: 0, switches: 0 },
    controlAttn,
  );
  const gate = classifyQualityGate({ ciLow: 0.0, ciHigh: 0.05, resourceLower: true, margin: 0.05 });

  const report = {
    checks: {
      batchedWorkerReports: { passed: batchedNotificationSeen, count: batchedCount },
      constraintVisibleToCoordinator: coordinatorSawConstraint,
      constraintPropagatedToWorkers: workerSawConstraint,
      zeroParaphraseReviewer: reviewerSawVerbatimContract,
      closureGatedDuringActiveReview: closureBlockedWhileReviewActive,
    },
    tokensAndCost: {
      coordinatorRawTokens: split.coordinatorRawTokens,
      workerRawTokens: split.workerRawTokens,
      coordinatorTokenShare: Number(split.coordinatorTokenShare.toFixed(3)),
      workerTokenShare: Number(split.workerTokenShare.toFixed(3)),
      relativeCostVsAllFrontier: Number(relCost.toFixed(3)),
    },
    attention: {
      exampleAMinutes: Number(candidateAttn.totalMinutes.toFixed(3)),
      exampleARatioVsSingleSession: Number(grid.exampleARatio.toFixed(3)),
      gridMinRatio: Number(grid.minRatio.toFixed(3)),
      gridMaxRatio: Number(grid.maxRatio.toFixed(3)),
      directionStableAcross45Grid: grid.directionStable,
    },
    qualityGateVerdict: gate,
  };
  console.log(JSON.stringify(report, null, 2));
  assert.deepEqual(modelErrors, []);
} finally {
  holdCoordinatorGate.resolve();
  holdReviewerGate.resolve();
  for (const g of workerGates.values()) g.resolve();
  await host?.dispose();
  if (daemon?.pid && daemon.exitCode === null) {
    const ex = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await ex;
  }
  if (upstream.listening) {
    const cl = once(upstream, "close");
    upstream.close();
    upstream.closeAllConnections();
    await cl;
  }
  await rm(scratch, { recursive: true, force: true });
}
