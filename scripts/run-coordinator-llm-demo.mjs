#!/usr/bin/env node
/**
 * Zero-API-key end-to-end integration demo for Slice 2B (`LlmPolicy` + Mod dependency host registration):
 *   1. Uses `orderHarnessesByPluginDependencies` from `@duya/client/host` to topologically register
 *      `duya-coding`, `duya-coordinator` (in `LlmPolicy` mode), and `duya-coordinator-worker`, and
 *      automatically derive `allowed_harnesses`.
 *   2. Sends a pure natural-language `project.start` (zero pre-scripted tasks!).
 *   3. Local Mock Model Provider drives BOTH:
 *      - Coordinator's `LlmPolicy`: autonomously decomposes the natural-language goal into TWO parallel
 *        `duya-coding` tasks (`add-logger`, `add-metrics`) with deterministic verification rules;
 *      - Both `duya-coding` workers: execute in isolated Git Worktrees and return `coding.subagent_result`;
 *      - Coordinator's `LlmPolicy` post-completion hook: generates human progress summaries (`coordinator.reply`)
 *        and distills shared conventions into `coordinator/memory/context.md` (`update_memory`).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "../sdk/typescript/packages/client-sdk/index.mjs";
import { parsePluginManifest } from "../packages/plugin/dist/index.js";
import { orderHarnessesByPluginDependencies } from "../packages/client/dist/host/index.js";
import {
  resolveCoordinatorHarness,
  resolveCoordinatorWorkerHarness,
} from "../agents/coordinator/dist/registration.js";
import { resolveCodingAgentHarness } from "../agents/coding/dist/registration.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernelBin = path.join(repoRoot, "kernel/target/debug/duya-kerneld");

if (!fs.existsSync(kernelBin)) {
  throw new Error(`duya-kerneld binary not found at ${kernelBin}. Run 'npm run kernel:build' first.`);
}

const t0 = Date.now();
function log(stage, message) {
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2).padStart(6, " ");
  process.stdout.write(`[+${elapsed}s] [${stage}] ${message}\n`);
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function waitForFile(filePath, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

class JournalTracker {
  constructor() {
    this.eventsByActor = new Map();
    this.waiters = [];
  }

  push(event) {
    let list = this.eventsByActor.get(event.actor_id);
    if (!list) {
      list = [];
      this.eventsByActor.set(event.actor_id, list);
    }
    list.push(event);
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const w = this.waiters[i];
      if (w.actorId === event.actor_id && w.predicate(event)) {
        clearTimeout(w.timer);
        this.waiters.splice(i, 1);
        w.resolve(event);
      }
    }
  }

  getEvents(actorId) {
    return this.eventsByActor.get(actorId) ?? [];
  }

  waitFor(actorId, predicate, label, timeoutMs = 30_000) {
    const existing = this.getEvents(actorId).find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        const seen = this.getEvents(actorId).map((e) => e.event_type).join(", ");
        reject(new Error(`Timed out waiting for '${label}' on ${actorId}. Seen: [${seen}]`));
      }, timeoutMs);
      this.waiters.push({ actorId, predicate, resolve, timer });
    });
  }
}

const loggerContent = "export function logInfo(msg: string) { return `[INFO] ${msg}`; }\n";
const metricsContent = "export function incMetric(name: string) { return `${name}+1`; }\n";

function startDualRoleMockModelProvider(sockPath) {
  let coordinatorPlans = 0;
  let coordinatorSummaries = 0;

  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";

    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.frame !== "call" || frame.op !== "provider.invoke") continue;
        const { args } = frame.payload;
        const systemText = typeof args?.system === "string" ? args.system : JSON.stringify(args?.system ?? "");
        const messagesText = JSON.stringify(args?.messages ?? []);

        let response;
        if (systemText.includes("Duya Project Coordinator")) {
          // Coordinator LlmPolicy call
          if (messagesText.includes("project.start")) {
            coordinatorPlans += 1;
            log("LLM-POLICY", "Decomposing natural-language goal into 2 parallel duya-coding tasks");
            response = {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    actions: [
                      {
                        kind: "create_tasks",
                        project_id: "llm-proj",
                        goal: "Add logger and metrics helpers in parallel",
                        tasks: [
                          {
                            id: "add-logger",
                            title: "Create logger helper",
                            prompt: "Create /workspace/src/logger.ts exporting logInfo.",
                            worker_template: "duya-coding",
                            verify_rules: [
                              { kind: "file_sha256", path: "/workspace/src/logger.ts", expected_sha256: sha256(loggerContent) },
                            ],
                          },
                          {
                            id: "add-metrics",
                            title: "Create metrics helper",
                            prompt: "Create /workspace/src/metrics.ts exporting incMetric.",
                            worker_template: "duya-coding",
                            verify_rules: [
                              { kind: "file_sha256", path: "/workspace/src/metrics.ts", expected_sha256: sha256(metricsContent) },
                            ],
                          },
                        ],
                      },
                      {
                        kind: "reply_user",
                        message: "Decomposed goal into 2 parallel coding tasks: add-logger and add-metrics.",
                      },
                    ],
                  }),
                },
              ],
              stopReason: "end_turn",
              usage: { inputTokens: 120, outputTokens: 90 },
              model: "mock-tech-lead",
            };
          } else {
            // Post-task completion summary + memory distillation
            coordinatorSummaries += 1;
            let eventTaskId = "";
            try {
              const rawText = args?.messages?.[0]?.content?.[0]?.text ?? "{}";
              eventTaskId = JSON.parse(rawText)?.event?.task_id ?? "";
            } catch {}
            const isLogger = eventTaskId === "add-logger";
            const note = isLogger
              ? "Structured logger helper is defined in src/logger.ts."
              : "Metrics counter helper is defined in src/metrics.ts.";
            response = {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    actions: [
                      {
                        kind: "reply_user",
                        message: isLogger
                          ? "Task add-logger completed and verified in its isolated worktree."
                          : "Task add-metrics completed and verified in its isolated worktree.",
                      },
                      { kind: "update_memory", notes: [note] },
                    ],
                  }),
                },
              ],
              stopReason: "end_turn",
              usage: { inputTokens: 110, outputTokens: 55 },
              model: "mock-tech-lead",
            };
          }
        } else {
          // duya-coding Worker call
          const isLogger = messagesText.includes("add-logger");
          const toolResults = (args?.messages ?? []).reduce(
            (acc, m) => acc + (Array.isArray(m?.content) ? m.content.filter((b) => b?.type === "tool_result").length : 0),
            0,
          );
          if (toolResults === 0) {
            response = {
              content: [
                {
                  type: "tool_use",
                  id: isLogger ? "call_write_logger" : "call_write_metrics",
                  name: "write",
                  input: {
                    path: isLogger ? "/workspace/src/logger.ts" : "/workspace/src/metrics.ts",
                    data: isLogger ? loggerContent : metricsContent,
                  },
                },
              ],
              stopReason: "tool_use",
              usage: { inputTokens: 90, outputTokens: 40 },
              model: "mock-coder",
            };
          } else {
            response = {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    summary: isLogger ? "Created src/logger.ts" : "Created src/metrics.ts",
                    changed_files: [isLogger ? "src/logger.ts" : "src/metrics.ts"],
                    verification: ["file written"],
                    artifacts: [],
                    open_questions: [],
                  }),
                },
              ],
              stopReason: "end_turn",
              usage: { inputTokens: 100, outputTokens: 45 },
              model: "mock-coder",
            };
          }
        }

        sock.write(
          `${JSON.stringify({
            frame: "reply",
            id: frame.id,
            ok: true,
            result: {
              output: response,
              usage: {
                input_tokens: response.usage.inputTokens,
                output_tokens: response.usage.outputTokens,
                cost_micros_usd: 0,
                invocations: 1,
                read_bytes: 0,
              },
            },
          })}\n`,
        );
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () =>
      resolve({
        server,
        stats: () => ({ coordinatorPlans, coordinatorSummaries }),
      }),
    );
  });
}

const EMPTY_CONSTRAINTS = {
  path_prefixes: null,
  allowed_hosts: null,
  allowed_methods: null,
  allowed_programs: null,
  allowed_harnesses: null,
  max_timeout_ms: null,
  max_bytes: null,
  allowed_secrets: null,
  extra: {},
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-coord-llm-"));
const dataDir = path.join(tmpDir, "data");
const workspaceDir = path.join(tmpDir, "workspace");
const kernelSock = path.join(tmpDir, "kernel.sock");
const modelSock = path.join(tmpDir, "mock-model.sock");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
fs.writeFileSync(path.join(workspaceDir, "README.md"), "# LLM Coordinator Demo\n", "utf8");
execFileSync("git", ["init", "-q"], { cwd: workspaceDir });
execFileSync("git", ["config", "user.email", "demo@duya.local"], { cwd: workspaceDir });
execFileSync("git", ["config", "user.name", "Duya Demo"], { cwd: workspaceDir });
execFileSync("git", ["add", "."], { cwd: workspaceDir });
execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: workspaceDir });

const plugins = [
  parsePluginManifest(JSON.parse(fs.readFileSync(path.join(repoRoot, "agents/coordinator/duya-plugin.json"), "utf8"))),
  parsePluginManifest(JSON.parse(fs.readFileSync(path.join(repoRoot, "agents/coding/duya-plugin.json"), "utf8"))),
];
const { orderedHarnesses, allowedHarnessesByPlugin } = orderHarnessesByPluginDependencies(
  [
    { ...resolveCoordinatorHarness({ env: { DUYA_COORDINATOR_POLICY: "llm" } }), pluginId: "builtin:duya-coordinator" },
    { ...resolveCodingAgentHarness({ idleMs: 5000 }), pluginId: "builtin:duya-coding" },
    resolveCoordinatorWorkerHarness(),
  ],
  plugins,
);
assert.deepEqual(
  orderedHarnesses.map((h) => h.name),
  ["duya-coding", "duya-coordinator", "duya-coordinator-worker"],
);
const derived = allowedHarnessesByPlugin["builtin:duya-coordinator"];
assert.deepEqual(derived, ["duya-coding"]);
log("HOST", `Topological harnesses=[${orderedHarnesses.map((h) => h.name).join(" -> ")}], derived=[${derived.join(", ")}]`);

const mockModel = await startDualRoleMockModelProvider(modelSock);
const kernelProc = spawn(
  kernelBin,
  ["serve", "--data-dir", dataDir, "--socket", kernelSock, "--durability", "full", "--log-level", "warn"],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DUYA_DATA_DIR: dataDir } },
);
let kernelStderr = "";
kernelProc.stderr.on("data", (d) => (kernelStderr += d.toString()));

let client = null;
try {
  await Promise.all([waitForFile(kernelSock), waitForFile(`${kernelSock}.h`)]);
  client = await connectClient(kernelSock);

  await client.resources.registerProvider({
    prefix: "/models/",
    endpoint: { type: "unix_socket", path: modelSock },
    descriptors: [
      {
        resource: "/models/default",
        action: "complete",
        description: "Dual-role mock model provider",
        args_schema: { type: "object" },
        result_schema: null,
        side_effect: false,
        fast_path: false,
      },
    ],
  });

  for (const reg of orderedHarnesses) {
    await client.harnesses.register(reg.name, reg.spec);
  }

  const { actor_id: coordinatorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: "duya-coordinator" },
    mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
    grants: [
      { resource_pattern: "/fs", actions: ["stat", "read", "readdir", "write"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      { resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      { resource_pattern: "/models/default", actions: ["complete"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
      {
        resource_pattern: "/actors",
        actions: ["spawn", "list", "wait", "cancel", "send"],
        policy: "allow",
        constraints: { ...EMPTY_CONSTRAINTS, allowed_harnesses: ["duya-coordinator-worker", ...derived] },
        expires_at_ms: null,
      },
      { resource_pattern: "/actors/*", actions: ["send", "wait", "cancel"], policy: "allow", constraints: EMPTY_CONSTRAINTS, expires_at_ms: null },
    ],
    budget: { max_tokens_in: null, max_tokens_out: null, max_cost_micro_usd: null, max_tool_calls: null, max_wall_ms: null },
    supervision: { on_parent_terminate: "cascade_kill", on_parent_cancel: "propagate_cancel", on_child_failure: "notify_parent" },
    metadata: { protocol: "duya.coordinator/v1", project_id: "llm-proj" },
    correlation_id: "slice2b-demo",
    idempotency_key: "spawn:slice2b-coordinator",
  });

  const tracker = new JournalTracker();
  await client.journal.watch(
    { actor_id: coordinatorId, from_seq: 0, include_children: true },
    { onEvent: (e) => tracker.push(e) },
  );

  log("USER", 'Sending natural-language goal: "Add logger and metrics helpers in parallel" (tasks=[])');
  await client.channels.send({
    actor_id: coordinatorId,
    idempotency_key: "msg:slice2b:start",
    priority: "normal",
    correlation_id: "slice2b-demo",
    payload: {
      kind: "project.start",
      project_id: "llm-proj",
      goal: "Add logger and metrics helpers in parallel",
      tasks: [],
    },
  });

  await tracker.waitFor(
    coordinatorId,
    (e) => e.event_type === "coordinator.phase" && e.payload?.phase === "idle",
    "slice2b idle",
  );

  const events = tracker.getEvents(coordinatorId);
  const replies = events.filter((e) => e.event_type === "coordinator.reply").map((e) => e.payload?.message);
  assert.ok(replies.some((r) => String(r).includes("Decomposed goal into 2 parallel coding tasks")));
  assert.ok(replies.some((r) => String(r).includes("add-logger completed")));
  assert.ok(replies.some((r) => String(r).includes("add-metrics completed")));

  const contextMd = fs.readFileSync(path.join(workspaceDir, "coordinator/memory/context.md"), "utf8");
  assert.match(contextMd, /Structured logger helper is defined in src\/logger\.ts/);
  assert.match(contextMd, /Metrics counter helper is defined in src\/metrics\.ts/);

  const statusMd = fs.readFileSync(path.join(workspaceDir, "coordinator/status.md"), "utf8");
  assert.match(statusMd, /\| `add-logger` \| `done` \|/);
  assert.match(statusMd, /\| `add-metrics` \| `done` \|/);
  assert.match(statusMd, /## Worktree Diff Summaries \(Pending Human Review\)/);

  const stats = mockModel.stats();
  assert.equal(stats.coordinatorPlans, 1);
  assert.equal(stats.coordinatorSummaries, 2);
  log("VERIFY", `LlmPolicy planned ${stats.coordinatorPlans}x, summarized ${stats.coordinatorSummaries}x, distilled memory into coordinator/memory/context.md`);
  log("DEMO", "SLICE 2B LLM-POLICY + PARALLEL DUYA-CODING E2E DEMO PASSED!");
} catch (err) {
  process.stderr.write(`\n[DEMO FAILED] ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  if (kernelStderr.trim()) process.stderr.write(`\n--- kerneld stderr ---\n${kernelStderr}\n`);
  process.exitCode = 1;
} finally {
  if (client) try { client.close(); } catch {}
  try { mockModel.server.close(); } catch {}
  if (kernelProc.exitCode === null) {
    kernelProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    if (kernelProc.exitCode === null) kernelProc.kill("SIGKILL");
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
