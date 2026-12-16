// Real Coordinator, Coding Worker, Kernel approval, worktree and receipts.
// Only the model is scripted. Run after building the Desktop plugin dependencies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { coordinatorPresentation } from "@duya/agent-coordinator/presentation";
import { createLocalWorkspaceBinding } from "@duya/client";
import { buildAgentSessionGrants, resolveContractBindings } from "@duya/plugin";
import { discoverPluginsInDir, resolvePluginEntryPath } from "@duya/plugin/node";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";

const root = await mkdtemp(join(tmpdir(), "duya-project-delivery-"));
const folder = join(root, "workspace");
const question = "What should the worker deliver?";
const options = ["Markdown report", "Plain text"];
const content = "Verified fixture report.\n";
const events = [];
const viaClient = process.env.DUYA_COORDINATOR_ACCEPT_FROM_CLIENT === "1";
let modelCalls = 0;
let host, failure, assignment, evidence;
const ofType = type => events.filter(event => event.event_type === type).map(event => event.payload);

async function until(label, predicate) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (failure) throw failure;
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}: ${JSON.stringify(events.slice(-8))}`);
}

function model({ messages, tools }) {
  const names = tools.map(tool => tool.function.name);
  const call = (name, args) => {
    assert(names.includes(name), `Missing tool: ${name}`);
    return { content: null, tool_calls: [{ id: "fixture_" + name, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] };
  };
  const result = name => messages.findLast(m => m.role === "tool" && m.tool_call_id === "fixture_" + name);
  const output = name => {
    const value = JSON.parse(result(name).content);
    assert(!value.error, JSON.stringify(value));
    return value;
  };
  if (!names.includes("create_agent")) {
    assert(JSON.stringify(messages).includes("Make the chosen Markdown report"));
    if (!result("write")) return call("write", { path: "/workspace/report.md", data: content });
    output("write");
    return { content: JSON.stringify({ summary: "REPORT_READY", changed_files: ["report.md"],
      verification: [], artifacts: ["/workspace/report.md"], open_questions: [] }) };
  }
  const userText = messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content));
  if (!userText.some(m => m.includes(options[0]))) return call("ask_question", { question, options });
  if (!result("create_agent")) return call("create_agent", {
    name: "Report writer", mode: "subagent", slot: "coding_worker", scope: "worktree",
    prompt: "Make the chosen Markdown report", goal: "Deliver report.md", done_when: ["report.md exists"],
    user_words: options[0],
  });
  assignment = output("create_agent");
  const target = { agent_id: assignment.actor_id, job_id: assignment.lastJobId };
  assert(target.agent_id && target.job_id);
  if (!userText.some(m => m.includes("REPORT_READY"))) {
    return call("send_message", { message: "Report assigned.", end_turn: true });
  }
  if (!result("verify_worker_result")) return call("verify_worker_result", target);
  evidence = output("verify_worker_result");
  assert.equal(evidence.state, "committed_result");
  assert.equal(evidence.worker_status, "completed");
  assert.equal(evidence.job_status, "verified");
  assert.equal(evidence.user_words, options[0]);
  assert.deepEqual(evidence.done_when, ["report.md exists"]);
  assert.equal(evidence.actor_id, target.agent_id);
  assert.equal(evidence.job_id, target.job_id);
  assert.deepEqual(evidence.artifact_checks, [{ claimed_path: "/workspace/report.md",
    path: assignment.worktree + "/report.md", state: "present_now" }]);
  if (!result("read_file")) return call("read_file", { path: evidence.artifact_checks[0].path });
  assert.match(result("read_file").content, /Verified fixture report/);
  if (!viaClient) {
    if (!result("close_job")) return call("close_job", { ...target, status: "accepted", note: "Report contents verified." });
    assert.equal(output("close_job").outcome, "accepted");
  }
  return call("send_message", { message: "Report verified.", end_turn: true });
}

try {
  await mkdir(folder);
  await writeFile(join(folder, "README.md"), "Unchanged main file.\n");
  const git = (...args) => execFileSync("git", ["-C", folder, ...args]);
  git("init", "-q");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "-qm", "fixture");
  host = await preparePluginDev({
    dataDir: join(root, "state"), socketPath: join(root, "kernel.sock"), ephemeral: true, mcpServers: [],
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "fixture", baseUrl: "https://fixture.invalid/v1" }],
    fetchImpl: async (url, req) => {
      try {
        assert.equal(new URL(url).hostname, "fixture.invalid");
        modelCalls++;
        const message = model(JSON.parse(req.body));
        return Response.json({ choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] });
      } catch (error) { failure ??= error; throw error; }
    },
  });
  const plugins = ["coordinator", "coding"].flatMap(name =>
    discoverPluginsInDir(new URL(`../../agents/${name}/`, import.meta.url).pathname, "bundled").plugins);
  const manifest = plugins.find(p => p.manifest.id === "builtin:duya-coordinator").manifest;
  const { plan } = resolveContractBindings({ plugins, resolveEntryPath: resolvePluginEntryPath });
  const { actor_id } = await host.sessions.createSession({
    harnessSpec: { type: "template", name: manifest.agent.harnessName },
    protocol: manifest.agent.protocol.id, traits: manifest.agent.protocol.traits,
    environment: createLocalWorkspaceBinding(folder),
    mounts: [{ virtual_path: "/workspace", host_path: folder, mode: "read_write" }],
    grants: buildAgentSessionGrants(manifest, plan, {
      defaultResourcePolicy: "ask", resourcePolicies: { "/fs": "allow", "/actors": "allow" },
      baseAllowedHarnesses: manifest.optionalDependencies.flatMap(item => item.harnesses ?? []),
    }),
  });
  const { journal, actors, channels, traps } = host.client;
  await journal.watch({ actor_id, from_seq: 0, include_children: false }, { onEvent: e => events.push(e) });
  const send = text => channels.send({ actor_id, idempotency_key: "fixture:" + text, priority: "normal",
    payload: { kind: "project.message", text } });
  await send("Choose a deliverable before starting.");
  await until("question before dispatch", () => ofType("coordinator.phase").at(-1)?.phase === "waiting_human");
  assert.deepEqual(ofType("coordinator.question").map(q => [q.question, q.options]), [[question, options]]);
  assert.equal((await actors.list({ parent_actor_id: actor_id })).actors.length, 0);
  await send(options[0]);
  await until("worktree approval", async () => {
    const trap = (await traps.list(actor_id, "OPEN")).traps.find(t => t.resource === "/process");
    if (!trap) return false;
    await traps.approve(trap.trap_id);
    return true;
  });
  await until("verified report", () => ofType("coordinator.reply").some(r => r.message === "Report verified."));
  if (viaClient) {
    const count = modelCalls;
    await channels.send({ actor_id, idempotency_key: "fixture:client-accept", priority: "normal",
      payload: { kind: "project.job.accept", actor_id: assignment.actor_id, job_id: assignment.lastJobId } });
    await until("client accepted exact job", () => ofType("coordinator.agent.updated")
      .some(event => event.agent.id === assignment.actor_id && event.agent.jobs[assignment.lastJobId]?.status === "closed"));
    assert.equal(modelCalls, count, "client acceptance does not invoke a model");
  }
  assert.equal(ofType("coordinator.question").length, 1);
  const children = (await actors.list({ parent_actor_id: actor_id })).actors;
  assert.deepEqual(children.map(a => a.actor_id), [assignment.actor_id]);
  const { entries } = await actors.entries({ actor_id: assignment.actor_id, limit: 100 });
  const receipt = entries.find(e => e.entry_id === evidence.receipt_entry_id);
  assert.equal(receipt.kind, "coding.subagent_result");
  assert.equal(receipt.data.task_id, assignment.lastJobId);
  assert.deepEqual(receipt.data.artifacts, ["/workspace/report.md"]);
  const updates = ofType("coordinator.agent.updated").map(e => e.agent)
    .filter(a => a.id === assignment.actor_id).map(a => a.jobs[assignment.lastJobId]);
  const states = updates.map(job => job.status);
  assert.deepEqual(states.filter((state, i) => state !== states[i - 1]), ["running", "reported", "verified", "closed"]);
  assert.equal(updates.at(-1).closeNote, viaClient ? undefined : "Report contents verified.");
  const view = events.reduce((state, event) =>
    coordinatorPresentation.reduce(state, { type: "journal_event", event }),
    coordinatorPresentation.initialize(actor_id, manifest.agent.protocol.id));
  assert.deepEqual(view.questions.map(q => [q.question, q.options]), [[question, options]]);
  assert.equal(view.userMessages.at(-1).message, options[0]);
  const agent = view.agents[assignment.actor_id];
  assert.equal(agent.unverifiedJobsCount, 0);
  assert.equal(agent.activeJobsCount, 0);
  const job = agent.jobs.find(j => j.jobId === assignment.lastJobId);
  assert.equal(job.status, "closed");
  assert.equal(job.closeNote, viaClient ? undefined : "Report contents verified.");
  assert.deepEqual(job.artifacts, receipt.data.artifacts);
  assert.equal(agent.worktree, assignment.worktree);
  if (process.env.DUYA_COORDINATOR_ASSERT_GIT === "1") {
    const { createServer } = await import("vite");
    const loader = await createServer({ configFile: false, server: { middlewareMode: true, watch: null } });
    try {
      const { readCoordinatorWorktree } = await loader.ssrLoadModule("/apps/desktop/src/main/coordinator-thread-git.ts");
      const rootActor = (await actors.get(actor_id)).actor;
      const workerActor = (await actors.get(assignment.actor_id)).actor;
      const rootMount = rootActor.mounts.find(mount => mount.virtual_path === "/workspace");
      const workerMount = workerActor.mounts.find(mount => mount.virtual_path === "/workspace");
      assert.equal(rootMount.host_path, folder);
      assert.equal(workerMount.host_path, join(folder, assignment.worktree.slice("/workspace/".length)));
      assert.equal(rootActor.environment.environment.id, workerActor.environment.environment.id);
      assert.equal(workerMount.mode, "read_write");
      assert.deepEqual(await readCoordinatorWorktree(rootMount.host_path, workerMount.host_path),
        { git: join(folder, ".git"), branch: null, detached: true });
    } finally { await loader.close(); }
  }
  assert.match(assignment.worktree, /^\/workspace\/\.duya\/worktrees\/[a-zA-Z0-9_-]+$/);
  assert.equal(await readFile(join(folder, assignment.worktree.slice("/workspace/".length), "report.md"), "utf8"), content);
  assert.equal(await readFile(join(folder, "README.md"), "utf8"), "Unchanged main file.\n");
  await assert.rejects(readFile(join(folder, "report.md")), { code: "ENOENT" });
  console.log("PASS question → chosen answer → approved worktree → Coding write → exact receipt + artifact + contents → accepted job (" + (viaClient ? "client" : "Coordinator") + ") → Desktop projection; main unchanged");
} finally {
  try { await host?.dispose(); } finally { await rm(root, { recursive: true, force: true }); }
}
