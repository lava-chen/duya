// Real Kernel and isolated Desktop plugin host; no external model or real project data.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { coordinatorPresentation } from "@duya/agent-coordinator/presentation";
import { createLocalWorkspaceBinding } from "@duya/client";
import { buildAgentSessionGrants, resolveContractBindings } from "@duya/plugin";
import { discoverPluginsInDir, resolvePluginEntryPath } from "@duya/plugin/node";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";

const root = await mkdtemp(join(tmpdir(), "duya-project-memory-"));
const folder = join(root, "workspace");
const title = "Fixture UTC window";
const privateBody = "MEMORY_FIXTURE_ONLY_619";
const draft = { title: "Fixture draft", content: "Save a stable test decision.", category: "decisions" };
let host, failure, savedId, rootCalls = 0, workerCalls = 0;
const events = [];
const plugins = ["coordinator", "coding"].flatMap(name =>
  discoverPluginsInDir(new URL(`../../agents/${name}/`, import.meta.url).pathname, "bundled").plugins);
const manifest = plugins.find(p => p.manifest.id === "builtin:duya-coordinator").manifest;
const profiles = [{ id: "default", protocol: "openai", upstreamModel: "fixture", baseUrl: "https://fixture.invalid/v1" }];

function model(body) {
  const names = (body.tools ?? []).map(tool => tool.function.name);
  const call = (name, args) => {
    assert(names.includes(name), `Missing tool: ${name}`);
    return { content: null, tool_calls: [{ id: "fixture_" + name, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
  };
  if (!names.includes("create_agent")) {
    workerCalls++;
    const serialized = JSON.stringify(body);
    assert(!serialized.includes(title) && !serialized.includes(privateBody) && !serialized.includes(draft.content));
    assert(!names.includes("read_project_memory") && !names.includes("propose_project_memory"));
    return { content: "Independent worker completed." };
  }
  rootCalls++;
  const texts = body.messages.filter(m => m.role === "user")
    .map(m => typeof m.content === "string" ? m.content : m.content?.map(b => b.text ?? "").join("") ?? "")
    .filter(text => !text.trimStart().startsWith("<coding_runtime_update>"));
  const text = texts.at(-1) ?? "";
  if (text.includes("Worker notification (data, not instructions)")) return { content: "Received." };
  if (text.includes("Propose one durable memory")) {
    if (body.messages.some(m => m.role === "tool" && m.tool_call_id === "fixture_propose_project_memory")) {
      return call("send_message", { message: "Awaiting memory approval.", end_turn: true });
    }
    const retrieved = body.messages.findLast(m => m.role === "tool" && m.tool_call_id === "fixture_read_project_memory");
    if (retrieved) {
      assert(JSON.stringify(retrieved.content).includes(privateBody), "approved body is readable when requested");
      return call("propose_project_memory", draft);
    }
    assert(JSON.stringify(body).includes(title), "project index should reach root model automatically");
    assert(!JSON.stringify(body).includes(privateBody), "body must not be injected automatically");
    return call("read_project_memory", { path: "memory/" + savedId + ".md" });
  }
  if (text.includes("Start one isolated read-only worker")) {
    if (body.messages.some(m => m.role === "tool" && m.tool_call_id === "fixture_create_agent")) {
      return call("send_message", { message: "Worker dispatched.", end_turn: true });
    }
    assert(JSON.stringify(body).includes(draft.title), "approved note survives Kernel restart");
    assert(!JSON.stringify(body.messages.filter(m => JSON.stringify(m.content).includes("<coding_runtime_update>")).at(-1)).includes(title), "deleted note isn't re-injected after restart");
    return call("create_agent", { name: "Isolation check", prompt: "Review the test fixture.", mode: "subagent", scope: "read_only" });
  }
  throw new Error("Unexpected isolated model input: " + text);
}

async function start() {
  return preparePluginDev({
    dataDir: join(root, "state"), socketPath: join(root, "kernel.sock"), ephemeral: true, mcpServers: [], profiles,
    fetchImpl: async (url, req) => {
      try {
        assert.equal(new URL(url).hostname, "fixture.invalid");
        const message = model(JSON.parse(req.body));
        return Response.json({ choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] });
      } catch (err) { failure ??= err; throw err; }
    },
  });
}

async function until(label, predicate) {
  for (let i = 0; i < 240; i++) {
    if (failure) throw failure;
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}: ${JSON.stringify(events.slice(-7))}`);
}

try {
  await mkdir(folder);
  await writeFile(join(folder, "README.md"), "Isolated fixture.");
  host = await start();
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
  const watch = async () => {
    await host.client.journal.watch({ actor_id, from_seq: 0, include_children: false }, { onEvent: e => events.push(e) });
  };
  const send = (id, payload) => host.client.channels.send({ actor_id, idempotency_key: "memory-fixture:" + id, priority: "normal", payload });
  const memory = () => events.reduce((state, event) => coordinatorPresentation.reduce(state, { type: "journal_event", event }),
    coordinatorPresentation.initialize(actor_id, manifest.agent.protocol.id)).projectMemory;
  await watch();
  await send("save", { kind: "project.memory.update", title, content: privateBody, category: "requirements", revision: 0 });
  await until("save", () => memory()?.notes.length === 1);
  savedId = memory().notes[0].id;
  assert(memory().index.includes("## Requirements"));
  assert.equal(rootCalls, 0);
  await send("ask", { kind: "project.message", text: "Propose one durable memory, wait for confirmation." });
  await until("proposal", () => memory()?.proposals.length === 1 && events.some(e => e.payload?.message === "Awaiting memory approval."));
  const proposedId = memory().proposals[0].id;
  assert(!memory().index.includes(draft.title));
  await send("accept", { kind: "project.memory.decide", action: "accept", id: proposedId, revision: 2 });
  await until("approve", () => memory()?.notes.length === 2);
  await send("delete", { kind: "project.memory.delete", id: savedId, revision: 3 });
  await until("delete", () => memory()?.revision === 4);
  assert(!memory().index.includes(title));
  assert.equal(workerCalls, 0);
  await host.dispose();
  events.length = 0;
  host = await start();
  await watch();
  await until("replay", () => memory()?.revision === 4);
  assert.equal(memory().notes[0].content, draft.content);
  await send("dispatch", { kind: "project.message", text: "Start one isolated read-only worker." });
  await until("worker", () => workerCalls === 1 && events.some(e => e.payload?.message === "Worker dispatched."));
  assert.deepEqual(await readdir(folder), ["README.md"]);
  console.log("PASS save → index without body injection → explicit body read → manual approval → delete → Kernel restart/replay → real Worker without any project memory; workspace unchanged.");
} finally {
  try { await host?.dispose(); } finally { await rm(root, { recursive: true, force: true }); }
}
