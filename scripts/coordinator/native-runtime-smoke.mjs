#!/usr/bin/env node
// Real Kernel + registered Coordinator/Coding processes. Only the upstream model is scripted.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalWorkspaceBinding } from "@duya/client";
import { ensureLocalHost, resolveKerneldBinary } from "@duya/client/host";
import { connectClient } from "@duya-ai/client-sdk";
import { buildCodingGrants } from "@duya/agent-coding/permissions";
import { encodeCodingInput } from "@duya/agent-coding/presentation";
import { buildAgentSessionGrants, resolveContractBindings } from "@duya/plugin";
import { discoverPluginsInDir, resolveLocalHarnesses, resolvePluginEntryPath } from "@duya/plugin/node";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";

const scratch = await mkdtemp(join(tmpdir(), "duya-coord-native-"));
const folder = join(scratch, "workspace");
const dataDir = join(scratch, "state");
const packagedCli = process.env.DUYA_TEST_PACKAGED_CLI;
const artifactDirectory = process.env.DUYA_TEST_HARNESS_ARTIFACTS;
if (Boolean(packagedCli) !== Boolean(artifactDirectory)) {
  throw new Error("Set DUYA_TEST_PACKAGED_CLI and DUYA_TEST_HARNESS_ARTIFACTS together.");
}
const constraintsOnly = process.argv.includes("--constraints-only");
const marker = "README_CONTENT_FROM_REAL_KERNEL_FS";
let host;
let rootId;
let daemon;
let launchCount = 0;
let daemonStderr = "";
let writeCalls = 0;
let suspendedWriteModel = false;
let recoveredWriteModel = false;
const crashGate = Promise.withResolvers();
const modelErrors = [];
const rootModelRequests = [];
const startedWorkers = new Set();
const upstreamModelByWorker = new Map();
const altProfile = "worker-alt";
const altModel = "gpt-4o-mini";
const defaultModel = "gpt-4o";
const observationsReported = new Set();
let createAgentCalls = 0;
let createTaskCalls = 0;
const workerGates = new Map(["FIRST", "PEER"].map(name => [name, Promise.withResolvers()]));
const workerResultCount = new Map();
const project = {
  plain: "E2E_PLAIN",
  repository: "E2E_REPO",
  shellWait: "E2E_SHELL_WAIT",
  spawn: "E2E_SPAWN",
  progress: "E2E_PROGRESS",
  task: "E2E_TASK",
  followup: "E2E_FOLLOWUP",
  restore: "E2E_RESTORE",
  write: "E2E_WRITE",
  worktree: "E2E_WORKTREE",
  unauthorizedProfile: "E2E_UNAUTHORIZED_PROFILE",
};

function complete(response, request, { text = null, calls = [] }) {
  const toolCalls = calls.map(({ name, id, args }) => ({
    id, type: "function", function: { name, arguments: JSON.stringify(args) },
  }));
  const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
  if (request.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const delta = toolCalls.length ? { tool_calls: toolCalls.map((tool, index) => ({ index, ...tool })) } : { content: text ?? "" };
    for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: finishReason }]) {
      response.write(`data: ${JSON.stringify({ model: "gpt-4o", choices: [choice] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ model: "gpt-4o", choices: [{
      index: 0, finish_reason: finishReason,
      message: { role: "assistant", content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
    }] }));
  }
}

function call(name, id, args = {}) { return { name, id: `call_${id}`, args }; }
function visibleReply(id, message, end_turn = true) { return call("send_message", id, { message, end_turn }); }
function textOf(content) {
  return typeof content === "string" ? content
    : (content ?? []).map(part => part.text ?? "").join("\n");
}
function lastMatching(messages, matches) {
  return messages.findLastIndex(message => message.role === "user" && matches.some(token => textOf(message.content).includes(token)));
}
function toolMessage(messages, id) {
  return messages.findLast(message => message.role === "tool" && message.tool_call_id === `call_${id}`);
}
function agentIdFrom(text) {
  const result = JSON.parse(text);
  const value = result.agent_id ?? result.actor_id ?? result.id ?? result.agent?.id ?? result.agent?.actor_id;
  assert.equal(typeof value, "string", `agent identity missing in tool result: ${text}`);
  return value;
}

const workerMarker = name => `E2E_WORKER_${name}`;
const workerSummary = name => `Worker-${name}-complete`;
const workers = ["FIRST", "PEER", "SECOND", "TREE"];
let worktreePath;
let firstAgentId;
let peerAgentId;
const codingParentPrompt = "E2E_CODING_PARENT";
const delegatedCoordinatorPrompt = "E2E_COORDINATOR_DELEGATE";
const delegatedSummary = "Native Coordinator returned the delegated result.";

async function model(response, request) {
  const messages = request.messages ?? [];
  const names = (request.tools ?? []).map(tool => tool.function?.name);
  if (messages.some(message => message.role === "user" && textOf(message.content).includes(delegatedCoordinatorPrompt))) {
    assert(names.includes("send_message"), "delegated Coordinator must retain its message tool");
    return complete(response, request, { calls: [visibleReply("delegated_result", delegatedSummary)] });
  }
  if (!names.includes("create_tasks")) {
    const delegated = lastMatching(messages, [codingParentPrompt]);
    if (delegated !== -1) {
      assert(names.includes("spawn_agent") && names.includes("wait_agent"), "Coding must expose delegation");
      const relevant = messages.slice(delegated + 1);
      const child = toolMessage(relevant, "coding_delegates");
      if (!child) return complete(response, request, { calls: [call("spawn_agent", "coding_delegates", {
        slot: "coordinator", prompt: delegatedCoordinatorPrompt, mode: "one_shot", role: "explorer",
      })] });
      const wait = toolMessage(relevant, "coding_wait");
      if (!wait) {
        const output = JSON.parse(textOf(child.content));
        assert(typeof output.child_actor_id === "string" && typeof output.task_id === "string", textOf(child.content));
        return complete(response, request, { calls: [call("wait_agent", "coding_wait", {
          mode: "all", targets: [{ child_actor_id: output.child_actor_id, task_id: output.task_id }],
        })] });
      }
      assert(textOf(wait.content).includes(delegatedSummary), "Coding wait did not receive the Coordinator summary");
      return complete(response, request, { text: "Coding received the Coordinator receipt." });
    }
    const index = lastMatching(messages, workers.map(workerMarker));
    if (index === -1) {
      assert(!Object.values(project).some(token => JSON.stringify(messages).includes(token)), "native Coordinator tool catalog missing send_message");
      assert.equal(names.length, 0, "unexpected model call without a fixture worker prompt");
      return complete(response, request, { text: "Fixture summary." });
    }
    const name = workers.find(value => textOf(messages[index].content).includes(workerMarker(value)));
    assert(name);
    if (constraintsOnly) {
      const jobPrompt = textOf(messages[index].content);
      if (name === "FIRST") assert(jobPrompt.includes("Regression constraint marker A"));
      if (name === "PEER") assert(!jobPrompt.includes("Regression constraint marker A"));
      if (name === "SECOND") {
        assert(jobPrompt.includes("Regression constraint marker B"));
        assert(!jobPrompt.includes("Regression constraint marker A"));
      }
    }
    startedWorkers.add(name);
    upstreamModelByWorker.set(name, request.model);
    const expectedModel = ["FIRST", "SECOND"].includes(name) ? altModel : defaultModel;
    assert.equal(request.model, expectedModel, `model routing for ${name} must not silently fall back`);
    await workerGates.get(name)?.promise;
    if (name === "TREE") {
      const result = toolMessage(messages.slice(index + 1), "tree_edit");
      if (!result) return complete(response, request, { calls: [
        call("write", "tree_edit", { path: "/workspace/README.md", data: "Edited only inside the isolated worktree.\n" }),
      ] });
      assert(!JSON.parse(textOf(result.content)).error, `isolated edit failed: ${textOf(result.content)}`);
    }
    workerResultCount.set(name, (workerResultCount.get(name) ?? 0) + 1);
    return complete(response, request, { text: JSON.stringify({
      summary: workerSummary(name), changed_files: [], verification: ["fixture"], artifacts: [], open_questions: [],
    }) });
  }

  assert(names.includes("create_agent") && names.includes("create_tasks"), "both independent tool families must be registered");
  const serialized = JSON.stringify(messages);
  rootModelRequests.push({ names, messages });
  const i = lastMatching(messages, [...Object.values(project), ...workers.map(workerSummary)]);
  const current = i < 0 ? "" : textOf(messages[i].content);
  const later = i < 0 ? messages : messages.slice(i + 1);
  const calls = (...items) => complete(response, request, { calls: items });
  for (const name of workers) {
    if (!current.includes(workerSummary(name))) continue;
    if (!observationsReported.has(name)) {
      observationsReported.add(name);
      return calls(visibleReply(`report_${name}`, `Integrated ${workerSummary(name)}`));
    }
    return complete(response, request, { text: "The worker result is already handled." });
  }
  if (current.includes(project.plain)) return calls(visibleReply("plain_reply", "Plain conversation works."));
  if (current.includes(project.repository)) {
    const read = toolMessage(later, "read");
    return read
      ? (assert.match(textOf(read.content), new RegExp(marker)), calls(visibleReply("read_reply", "Repository read works.")))
      : calls(call("read_file", "read", { path: "/workspace/README.md" }));
  }
  if (current.includes(project.shellWait)) {
    assert(names.includes("bash_wait"), "Coordinator must expose the shared wait tool");
    const start = toolMessage(later, "start_shell_wait");
    if (!start) return calls(call("run_shell","start_shell_wait",{ command:"sleep 0.9; printf COORDINATOR_SHELL_READY",background:true }));
    const job = JSON.parse(textOf(start.content));
    assert.match(job.job_id,/^job_/);
    const waited = toolMessage(later, "wait_shell");
    if (!waited) return calls(call("bash_wait","wait_shell",{job_id:job.job_id}));
    const outcome = JSON.parse(textOf(waited.content));
    assert.equal(outcome.job_id,job.job_id);
    assert.equal(outcome.exit_code,0);
    assert.equal(outcome.stdout,"COORDINATOR_SHELL_READY");
    return calls(visibleReply("shell_wait_done","Coordinator resumed the opted-in shell job."));
  }
  if (current.includes(project.unauthorizedProfile)) {
    const profiles = toolMessage(later, "reject_profile_catalog");
    if (!profiles) return calls(call("list_worker_models", "reject_profile_catalog"));
    assert(!textOf(profiles.content).includes(altProfile), "unauthorized mounted model must not be advertised");
    const result = toolMessage(later, "reject_profile_spawn");
    if (!result) return calls(call("create_agent", "reject_profile_spawn", {
      name: "Unauthorized alternate model", mode: "worker", slot: "coding_worker", scope: "read_only",
      prompt: "Unauthorized model route should not spawn a worker.", model_profile: altProfile,
    }));
    assert.equal(JSON.parse(textOf(result.content)).error, `Worker model profile is not available to this project: ${altProfile}`);
    const environment = toolMessage(later, "reject_foreign_environment");
    if (!environment) return calls(call("create_agent", "reject_foreign_environment", {
      name: "Cross-environment worker", mode: "worker", slot: "coding_worker", scope: "worktree",
      prompt: "A foreign environment must be denied before creating a worktree.", environment_id: "ssh:other-project",
    }));
    assert.match(JSON.parse(textOf(environment.content)).error, /cross-environment supervised spawn is not supported/);
    return calls(visibleReply("reject_profile_reply", "Unauthorized model and foreign environment were rejected."));
  }
  if (current.includes(project.spawn)) {
    const catalog = toolMessage(later, "profile_catalog");
    if (!catalog) return calls(call("list_worker_models", "profile_catalog"));
    const allowed = JSON.parse(textOf(catalog.content));
    assert(allowed.model_profiles.includes(altProfile), "authorized mounted Worker model must be advertised");
    assert.equal(allowed.environment_id, "local:default");
    const one = toolMessage(later, "spawn_one");
    const two = toolMessage(later, "spawn_two");
    if (!one && !two) {
      createAgentCalls += 2;
      return calls(
        call("create_agent", "spawn_one", { name: "Long-lived researcher", mode: "worker", scope: "read_only", slot: "coding_worker", prompt: workerMarker("FIRST"), model_profile: altProfile, environment_id: allowed.environment_id }),
        call("create_agent", "spawn_two", { name: "Independent reviewer", mode: "subagent", scope: "read_only", slot: "reviewer", workspace_scope: "review", prompt: workerMarker("PEER") }),
      );
    }
    assert(one && two, "both parallel creation results must be returned");
    firstAgentId = agentIdFrom(textOf(one.content));
    peerAgentId = agentIdFrom(textOf(two.content));
    assert.notEqual(firstAgentId, peerAgentId);
    if (toolMessage(later, "spawn_ack")) return calls(visibleReply("spawn_yield", "Coordinator remains available."));
    return calls(visibleReply("spawn_ack", "Workers dispatched.", false));
  }
  if (current.includes(project.progress)) {
    assert(!workerResultCount.size, "Coordinator must answer while both model gates remain held");
    return calls(visibleReply("progress_reply", "Still available while workers run."));
  }
  if (current.includes(project.task)) {
    const result = toolMessage(later, "task_create");
    if (!result) {
      createTaskCalls++;
      return calls(call("create_tasks", "task_create", {
        tasks: [{ title: "Review documentation", description: "Independent tracker task.", priority: "high", agentIds: [firstAgentId] }],
      }));
    }
    const list = toolMessage(later, "task_list");
    if (!list) return calls(call("list_tasks", "task_list"));
    assert.match(textOf(list.content), /Review documentation/);
    assert(textOf(list.content).includes(firstAgentId), "tracked task was not associated with the worker");
    return calls(visibleReply("task_reply", "Tracker updated without spawning."));
  }
  if (current.includes(project.followup)) {
    if (!toolMessage(later, "worker_followup")) return calls(call("send_to_agent", "worker_followup", { agent_id: firstAgentId, message: workerMarker("SECOND") }));
    return calls(visibleReply("followup_reply", "Follow-up assigned to existing worker."));
  }
  if (current.includes(project.write)) {
    const result = toolMessage(later, "write_effect");
    if (!result) {
      writeCalls++;
      return calls(call("write_file", "write_effect", { path: "/workspace/change.txt", content: "One committed effect.\n" }));
    }
    const output = JSON.parse(textOf(result.content));
    assert(!output.error && Number(output.bytes_written ?? output.bytesWritten) > 0, JSON.stringify(output));
    if (!suspendedWriteModel) {
      suspendedWriteModel = true;
      await crashGate.promise;
      return;
    }
    recoveredWriteModel = true;
    return calls(visibleReply("write_reply", "Write continuation survived the Kernel crash."));
  }
  if (current.includes(project.worktree)) {
    const child = toolMessage(later, "tree_spawn");
    if (!child) return calls(call("create_agent", "tree_spawn", {
      name: "Isolated editor", mode: "subagent", slot: "coding_worker", scope: "worktree", prompt: workerMarker("TREE"),
    }));
    worktreePath = JSON.parse(textOf(child.content)).worktree;
    assert.match(worktreePath, /^\/workspace\/\.duya\/worktrees\/[a-zA-Z0-9_-]+$/);
    return calls(visibleReply("tree_ack", "Isolated Worker dispatched."));
  }
  if (current.includes(project.restore)) {
    assert(serialized.includes("Plain conversation works."), "restarted model did not receive its earlier transcript");
    const list = toolMessage(later, "restore_list");
    if (!list) return calls(call("list_tasks", "restore_list"));
    assert.match(textOf(list.content), /Review documentation/);
    assert(textOf(list.content).includes(firstAgentId), "task association was not recovered");
    const registry = toolMessage(later, "restore_agents");
    if (!registry) return calls(call("list_agents", "restore_agents"));
    const rows = JSON.parse(textOf(registry.content));
    assert(Array.isArray(rows) && rows.some(agent => agent.id === firstAgentId && agent.mode === "worker"));
    assert(rows.some(agent => agent.id === peerAgentId && agent.mode === "subagent"));
    return calls(visibleReply("restore_reply", "Project history and worker reference recovered."));
  }
  // A terminal system notice may prompt the Coordinator after the worker has already reported.
  return complete(response, request, { text: "No additional action is needed for this notification." });
}

const upstream = createServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await model(res, JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (error) {
    modelErrors.push(error);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: String(error) } }));
  }
});

const journal = new Map();
let modelUrl;
async function startHost() {
  const socketPath = join(scratch, `kernel-${++launchCount}.sock`);
  daemonStderr = "";
  daemon = spawn(resolveKerneldBinary(), ["serve", "--data-dir", dataDir, "--socket", socketPath, "--durability", "full", "--log-level", "warn"],
    { stdio: ["ignore", "ignore", "pipe"] });
  daemon.stderr.on("data", data => { daemonStderr = (daemonStderr + data.toString()).slice(-4000); });
  await until("isolated Kernel accepts connections", async () => {
    if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error(`Kernel exited early: ${daemonStderr}`);
    let probe;
    try { probe = await connectClient(socketPath); return await probe.health(); }
    catch { return false; }
    finally { probe?.close(); }
  });
  const options = {
    dataDir, socketPath, ephemeral: true, durability: "full", mcpServers: [],
    profiles: [
      { id: "default", protocol: "openai", upstreamModel: defaultModel, baseUrl: modelUrl, apiKey: "test" },
      { id: altProfile, protocol: "openai", upstreamModel: altModel, baseUrl: modelUrl, apiKey: "test" },
    ],
  };
  const local = packagedCli ? resolveLocalHarnesses({ dataDir }) : null;
  const instance = local
    ? await ensureLocalHost({ ...options, harnesses: [...local.agents, ...local.workers], defaultHarnessName: local.defaultHarnessName })
    : await preparePluginDev(options);
  assert(instance.registeredHarnesses.includes("duya-coordinator"));
  assert(instance.registeredHarnesses.includes("duya-coding"));
  return instance;
}
async function stopDaemon(signal) {
  if (!daemon?.pid || daemon.exitCode !== null || daemon.signalCode !== null) return;
  const exited = once(daemon, "exit");
  daemon.kill(signal);
  const [code, received] = await exited;
  if (signal === "SIGKILL") assert.deepEqual([code, received], [null, "SIGKILL"]);
}
async function watch() {
  const from_seq = Math.max(0, ...journal.keys());
  await host.client.journal.watch({ actor_id: rootId, from_seq, include_children: false }, {
    onEvent: event => journal.set(event.seq, event),
  });
}
function events(type) { return [...journal.values()].filter(event => event.event_type === type); }
async function until(description, check, timeout = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (modelErrors.length) throw modelErrors[0];
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  const recent = [...journal.values()].slice(-36).map(event => `${event.event_type}:${JSON.stringify(event.payload)}`).join("\n");
  throw new Error(`Timed out: ${description}\nRecent journal:\n${recent}`);
}
async function send(text, id = text, actorId = rootId) {
  return host.client.channels.send({
    actor_id: actorId, idempotency_key: `coordinator-e2e:${id}`, priority: "normal",
    payload: { kind: "project.message", text },
  });
}
async function reply(message) {
  return until(message, () => events("coordinator.reply").find(event => event.payload?.message === message));
}
async function parked() {
  await until("Coordinator parked", async () => (await host.client.actors.get(rootId)).actor.status === "PARKED");
}
async function children() {
  return (await host.client.actors.list({ parent_actor_id: rootId })).actors;
}

try { acceptance: {
  await mkdir(folder);
  if (packagedCli) {
    for (const name of ["coding", "coordinator", "notebook"]) {
      execFileSync(join(packagedCli, "runtime/node"), [
        join(packagedCli, "app/cli.cjs"), "plugin", "install-local", join(artifactDirectory, name), "--trust",
      ], { cwd: folder, env: { ...process.env, DUYA_DATA_DIR: dataDir }, stdio: "inherit" });
    }
  }
  await mkdir(join(folder,"review"));
  await writeFile(join(folder, "README.md"), marker + "\n");
  const git = (...args) => execFileSync("git", ["-C", folder, ...args]);
  git("init", "-q");
  git("add", "README.md");
  git("-c", "user.name=Duya Native E2E", "-c", "user.email=fixture@invalid", "commit", "-qm", "test fixture");
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  modelUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  host = await startHost();
  const installed = packagedCli ? resolveLocalHarnesses({ dataDir }) : null;
  const plugins = installed?.plugins ?? ["coordinator", "coding"].flatMap(name =>
    discoverPluginsInDir(new URL(`../../agents/${name}/`, import.meta.url).pathname, "bundled").plugins);
  const manifest = plugins.find(item => item.manifest.id === "builtin:duya-coordinator").manifest;
  const resolution = installed?.resolution ?? resolveContractBindings({ plugins, resolveEntryPath: resolvePluginEntryPath });
  const grants = buildAgentSessionGrants(manifest, resolution.plan, {
    defaultResourcePolicy: "ask",
    resourcePolicies: { "/fs": "allow", "/actors": "allow" },
    baseAllowedHarnesses: manifest.optionalDependencies?.flatMap(item => item.harnesses ?? []),
  });
  const defaultGrant = grants.find(grant => grant.resource_pattern === "/models/default");
  assert(defaultGrant, "fixture expects manifest to grant only the default model");
  assert(!grants.some(grant => grant.resource_pattern === "/models/*" && grant.policy !== "deny"));
  const alternate = { ...defaultGrant, resource_pattern: `/models/${altProfile}` };
  const coordinatorSessionSpec = {
    harnessSpec: { type: "template", name: manifest.agent.harnessName },
    protocol: manifest.agent.protocol.id, traits: manifest.agent.protocol.traits,
    environment: createLocalWorkspaceBinding(folder),
    mounts: [{ virtual_path: "/workspace", host_path: folder, mode: "read_write" }],
  };
  rootId = (await host.sessions.createSession({
    ...coordinatorSessionSpec,
    grants: [...grants, alternate], metadata: { title: "Native Coordinator smoke" },
  })).actor_id;
  await watch();

  await send(project.plain);
  await reply("Plain conversation works.");
  await parked();
  assert.equal(events("coordinator.task.updated").length, 0);
  assert.equal((await children()).length, 0);
  console.log("[plain] visible reply; no Agents or Tasks appeared");
  await send(project.repository);
  await reply("Repository read works.");
  await parked();
  assert.equal(await readFile(join(folder, "README.md"), "utf8"), marker + "\n");
  console.log("[workspace] native tool returned a marker from a real Kernel-mounted file");

  await send(project.shellWait);
  const shellTrap = await until("Coordinator shell routes through approval", async () =>
    (await host.client.traps.list(rootId, "OPEN")).traps.find(row => row.resource === "/process"));
  await host.client.traps.approve(shellTrap.trap_id);
  await reply("Coordinator resumed the opted-in shell job.");
  await parked();
  const { entries: shellEntries } = await host.client.actors.entries({ actor_id:rootId, limit:100 });
  assert.equal(shellEntries.filter(entry=>entry.kind==="conversation.tool_result" && entry.data?.toolName==="bash_wait").length,1);
  console.log("[shell] approved local run_shell; Coordinator parked and resumed the same job once");

  if (constraintsOnly) {
    await send("/constraint set /workspace/src smoke 30m Regression constraint marker A");
    await until("constraint A saved", () => events("coordinator.constraint.updated").length === 1);
    await parked();
  }
  await send(project.spawn);
  await until("both workers reached independently held model calls", () => {
    const failure = events("coordinator.worker.message").find(event => event.payload?.status === "failed");
    if (failure) throw new Error(`worker failed before its model gate: ${failure.payload.message}`);
    return startedWorkers.has("FIRST") && startedWorkers.has("PEER");
  });
  await reply("Workers dispatched.");
  await reply("Coordinator remains available.");
  await parked();
  const createdChildren = await children();
  assert.equal(createdChildren.length, 2);
  for (const { actor_id } of createdChildren) {
    const { actor: child } = await host.client.actors.get(actor_id);
    assert(child.mounts.some(mount => mount.virtual_path === "/workspace" && mount.mode === "read_only"),
      "worker workspace alias must use read-only mount");
    if (actor_id === peerAgentId) assert(child.mounts.some(mount =>
      mount.virtual_path === "/workspace" && mount.host_path === join(folder,"review")),
      "reviewer sees only the requested authorized subdirectory");
    const { grants: childGrants } = await host.client.resources.grants(actor_id);
    const modelGrants = childGrants.filter(grant => grant.resource_pattern.startsWith("/models/") && grant.policy !== "deny");
    if (actor_id === firstAgentId) assert.deepEqual(modelGrants.map(grant => grant.resource_pattern), [`/models/${altProfile}`]);
    assert(!childGrants.some(grant => grant.resource_pattern === "/process" && grant.policy !== "deny"),
      "read-only workers must not receive shell authority");
    assert(childGrants.filter(grant => grant.resource_pattern === "/fs" && grant.policy !== "deny")
      .every(grant => grant.actions.every(action => ["read", "stat", "readdir"].includes(action))),
      "worker filesystem allowlist must remain read-only");
  }
  assert.equal(events("coordinator.task.updated").length, 0, "creating Agents cannot create tasks");
  await send(project.progress);
  await reply("Still available while workers run.");
  await parked();
  console.log("[parallel] two real workers held in model calls while the Coordinator replied and parked");
  workerGates.get("FIRST").resolve();
  await reply("Integrated Worker-FIRST-complete");
  await parked();
  workerGates.get("PEER").resolve();
  await reply("Integrated Worker-PEER-complete");
  await parked();
  assert.equal(events("coordinator.worker.message").filter(event => event.payload?.actor_id === firstAgentId).length, 1);
  console.log("[wake] parked Coordinator handled the two independently released Worker results");

  await send(project.task);
  await reply("Tracker updated without spawning.");
  await parked();
  const trackedEvents = events("coordinator.task.updated");
  assert.equal(trackedEvents.length, 1);
  assert.equal(trackedEvents[0].payload.task.title, "Review documentation");
  assert.deepEqual(trackedEvents[0].payload.task.agentIds, [firstAgentId]);
  assert.equal((await children()).length, 2, "creating a Task cannot spawn an Agent");
  console.log("[tracker] separate task associated to Worker, no new Actor");
  if (constraintsOnly) {
    await send("/constraint set /workspace/src smoke 30m Regression constraint marker B");
    await until("constraint B saved", () => events("coordinator.constraint.updated").length === 2);
    await parked();
  }
  await send(project.followup);
  await reply("Follow-up assigned to existing worker.");
  await reply("Integrated Worker-SECOND-complete");
  await parked();
  assert.equal((await children()).length, 2);
  assert.equal(events("coordinator.worker.message").filter(event => event.payload?.actor_id === firstAgentId).length, 2);
  assert.equal(upstreamModelByWorker.get("FIRST"), altModel);
  assert.equal(upstreamModelByWorker.get("SECOND"), altModel);
  assert.equal(upstreamModelByWorker.get("PEER"), defaultModel);
  console.log("[reuse] same Worker used its distinct, exact-granted upstream route for both messages");

  if (constraintsOnly) {
    assert.deepEqual(modelErrors, []);
    console.log("[constraints] actual Worker model inputs: first scoped constraint, sibling excluded, replacement on reuse");
    break acceptance;
  }
  const file = join(folder, "change.txt");
  const writeSeq = (await send(project.write)).seq;
  await until("first continuation is in-flight after the filesystem effect", () => suspendedWriteModel);
  assert.equal(await readFile(file, "utf8"), "One committed effect.\n");
  const beforeCrash = await stat(file, { bigint: true });
  const effectRecords = () => events("EFFECT_SETTLED").filter(event => event.payload?.idempotency_key?.startsWith(`c:${writeSeq}:`));
  await until("Kernel ledger settled the filesystem write", () => effectRecords().length === 1);
  assert(!events("coordinator.reply").some(event => event.payload?.message === "Write continuation survived the Kernel crash."));
  await stopDaemon("SIGKILL");
  crashGate.resolve();
  await host.dispose();
  host = undefined;
  host = await startHost();
  await watch();
  await send(project.task); // Exact duplicate inbox keys after the daemon restarts.
  await send(project.write);
  await send(project.restore); // Wake the existing actor, not a replacement.
  await reply("Write continuation survived the Kernel crash.");
  await reply("Project history and worker reference recovered.");
  await parked();
  assert.equal(events("coordinator.task.updated").length, 1, "duplicate effect must not mutate the tracker twice");
  assert(recoveredWriteModel);
  assert.equal(writeCalls, 1, "file-writing tool was emitted again after recovery");
  assert.equal(effectRecords().length, 1, "filesystem write settled more than once");
  const afterCrash = await stat(file, { bigint: true });
  assert.equal(afterCrash.ino, beforeCrash.ino);
  assert.equal(afterCrash.mtimeNs, beforeCrash.mtimeNs);
  console.log("[crash] SIGKILL while awaiting post-write reasoning; resumed, exactly one filesystem effect, inode and mtime unchanged");
  assert.equal(createTaskCalls, 1);
  assert.equal(createAgentCalls, 2);
  assert.equal((await children()).length, 2);
  for (const name of workers.filter(name => name !== "TREE")) assert.equal(workerResultCount.get(name), 1);
  await send(project.worktree);
  const trap = await until("isolated git worktree waits for a real approval", async () =>
    (await host.client.traps.list(rootId, "OPEN")).traps.find(row => row.resource === "/process"));
  assert.equal((await children()).length, 2, "isolated Worker must not start before approval");
  await host.client.traps.approve(trap.trap_id);
  await reply("Isolated Worker dispatched.");
  await reply("Integrated Worker-TREE-complete");
  await parked();
  assert.equal(workerResultCount.get("TREE"), 1);
  assert.equal(await readFile(join(folder, "README.md"), "utf8"), marker + "\n");
  assert.equal(await readFile(join(folder, worktreePath.slice("/workspace/".length), "README.md"), "utf8"),
    "Edited only inside the isolated worktree.\n");
  console.log("[worktree] real git approval and Coding edit stayed inside the detached worktree");
  const { entries } = await host.client.actors.entries({ actor_id: rootId, limit: 200 });
  assert(entries.length > 0, "project transcript must be persisted in Kernel entries");
  const codingManifest = plugins.find(item => item.manifest.id === "builtin:duya-coding").manifest;
  const codingActorId = (await host.sessions.createSession({
    harnessSpec: { type: "template", name: codingManifest.agent.harnessName },
    protocol: codingManifest.agent.protocol.id, traits: codingManifest.agent.protocol.traits,
    environment: createLocalWorkspaceBinding(folder),
    mounts: [{ virtual_path: "/workspace", host_path: folder, mode: "read_write" }],
    grants: buildCodingGrants("ask", { contractPlan: resolution.plan }),
  })).actor_id;
  await host.client.channels.send({
    actor_id: codingActorId, idempotency_key: "coordinator-e2e:reverse-delegation", priority: "normal",
    payload: encodeCodingInput(codingParentPrompt),
  });
  await until("Coding received delegated result via wait_agent", async () => {
    const { entries: turns } = await host.client.actors.entries({ actor_id: codingActorId, limit: 100 });
    return turns.find(turn => turn.kind === "conversation.assistant_turn" && JSON.stringify(turn.data).includes("Coding received the Coordinator receipt."));
  });
  const { actors: delegatedActors } = await host.client.actors.list({ parent_actor_id: codingActorId });
  assert.equal(delegatedActors.length, 1);
  assert.equal(delegatedActors[0].harness_spec.name, "duya-coordinator");
  const { entries: receipts } = await host.client.actors.entries({ actor_id: delegatedActors[0].actor_id, limit: 40 });
  const durableReceipt = receipts.filter(entry => entry.kind === "coding.subagent_result");
  assert.equal(durableReceipt.length, 1);
  assert.equal(durableReceipt[0].data.status, "completed");
  assert.equal(durableReceipt[0].data.summary, delegatedSummary);
  console.log("[reverse contract] actual Coding Agent spawned the native Coordinator through its bound slot and received its durable receipt");

  const restrictedRoot = (await host.sessions.createSession({
    ...coordinatorSessionSpec, grants, metadata: { title: "Restricted Coordinator model route fixture" },
  })).actor_id;
  const restrictedReplies = [];
  await host.client.journal.watch({ actor_id: restrictedRoot, from_seq: 0, include_children: false }, {
    onEvent: event => { if (event.event_type === "coordinator.reply") restrictedReplies.push(event.payload?.message); },
  });
  await send(project.unauthorizedProfile, project.unauthorizedProfile, restrictedRoot);
  await until("restricted Coordinator rejected model without granting a Worker", () =>
    restrictedReplies.includes("Unauthorized model and foreign environment were rejected."));
  assert.equal((await host.client.actors.list({ parent_actor_id: restrictedRoot })).actors.length, 0);
  assert.equal((await host.client.traps.list(restrictedRoot, "OPEN")).traps.length, 0,
    "cross-environment denial must happen before any worktree approval is created");
  console.log("[authority] a default-only Coordinator cannot use the mounted alternate model or request a foreign environment; no Actor or approval created");

  assert.deepEqual(modelErrors, []);
  assert(rootModelRequests.length > 6);
  console.log("Coordinator native runtime: plain chat, real workspace read, concurrent workers and user chat, park/wake, reusable worker, independent tracker, Kernel restart and duplicate delivery passed.");
} } finally {
  for (const gate of workerGates.values()) gate.resolve();
  crashGate.resolve();
  await host?.dispose();
  await stopDaemon("SIGTERM");
  if (upstream.listening) {
    const closed = once(upstream, "close");
    upstream.close();
    upstream.closeAllConnections();
    await closed;
  }
  await rm(scratch, { recursive: true, force: true });
}
