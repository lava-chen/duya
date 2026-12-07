import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildCodingGrants } from "../../../agents/coding/dist/permissions.js";
import { resolveCodingAgentHarness } from "../../../agents/coding/dist/registration.js";
import { createLocalWorkspaceBinding } from "../../../packages/client/dist/core/index.js";
import { connectClient } from "@duya-ai/client-sdk";
import { ensureLocalHost } from "../../../packages/client/dist/host/index.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "duya-model-jobs-"));
const sock = join(dir, "kernel.sock");
const workspace = join(dir, "workspace");
const bin = process.env.DUYA_KERNEL_BIN ?? join(root, "kernel/target/debug/duya-kerneld");
let daemon;
let host;
let stderr = "";
let serial = 0;
const routines = new Map();
const sessions = [];
async function until(probe, matches, label) {
  let last;
  for (let n = 0; n < 150; n += 1) {
    try {
      last = await probe();
      if (matches(last)) return last;
    } catch (error) { last = String(error); }
    await delay(80);
  }
  throw new Error(`${label}: ${JSON.stringify(last)}\n${stderr.slice(-2500)}`);
}
function reply(command) {
  const call = command && {
    index: 0, id: `call_fixture_${++serial}`, type: "function",
    function: { name: command.name, arguments: JSON.stringify(command.args) },
  };
  const item = (delta, finish_reason) => JSON.stringify({
    id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
    choices: [{ index: 0, delta, finish_reason }],
  });
  const delta = call ? { role: "assistant", tool_calls: [call] } : { role: "assistant", content: "done" };
  return new Response(`data: ${item(delta, null)}\n\ndata: ${item({}, call ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } });
}
async function connect() {
  daemon = spawn(bin, ["serve", "--data-dir", dir, "--socket", sock], { stdio: ["ignore", "ignore", "pipe"] });
  daemon.stderr.on("data", chunk => { stderr += chunk; });
  await until(async () => {
    if (daemon.exitCode !== null) throw new Error(`daemon exited: ${daemon.exitCode}`);
    if (!(await stat(sock)).isSocket()) return false;
    const probe = await connectClient(sock);
    try {
      return await probe.health();
    } finally {
      probe.close();
    }
  }, Boolean, "daemon responds on its socket");
  return ensureLocalHost({
    dataDir: dir, ephemeral: true, harnesses: [resolveCodingAgentHarness()],
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "fixture", apiKey: "fixture-only" }],
    fetchImpl: async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      const key = messages.filter(m => m.role === "user").flatMap(m =>
        typeof m.content === "string" ? [m.content] : m.content.map(part => part.text),
      ).findLast(text => routines.has(text));
      assert.ok(key, "fixture routine selected");
      return reply(routines.get(key).shift());
    },
  });
}
async function createSession() {
  const actor = await host.sessions.createSession({
    harnessSpec: { type: "template", name: host.defaultHarnessName },
    protocol: "duya.coding/v1", traits: ["duya.conversation/v1", "duya.interaction/v1", "duya.artifacts/v1"],
    environment: createLocalWorkspaceBinding(workspace, "workspace"),
    mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
    grants: buildCodingGrants("auto-approve"),
  });
  const session = await host.sessions.openSession(actor.actor_id);
  sessions.push(session);
  return session;
}
async function step(session, key, name, args) {
  const results = async () => (await host.client.actors.entries({ actor_id: session.actorId, limit: 200 }))
    .entries.filter(e => e.kind === "conversation.tool_result").map(e => e.data);
  const baseline = (await results()).length;
  routines.set(key, [{ name, args }]);
  await session.send({ kind: "user_msg", content: [{ type: "text", text: key }] });
  return (await until(results, rows => rows.length > baseline, key)).at(-1);
}
async function shutdown() {
  for (const session of sessions.splice(0)) await session.close();
  await host?.dispose();
  host = undefined;
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGINT");
    await exited;
  }
}
try {
  await mkdir(workspace);
  host = await connect();
  const owner = await createSession();
  const other = await createSession();
  const start = await step(owner, "start-first", "bash", {
    command: "printf 'once\\n' >> launches; printf first; sleep 3; printf second",
    background: true, timeoutMs: 10000,
  });
  assert.equal(start.ok, true, JSON.stringify(start));
  const id = start.output.job_id;
  assert.ok(id);
  const pass = await step(owner, "first-log", "bash_status", { job_id: id, wait_ms: 1000 });
  assert.ok(pass.ok);
  assert.equal(pass.output.status, "running");
  assert.equal(pass.output.chunks.map(c => c.text).join(""), "first");
  const cursor = pass.output.next_seq;
  const observe = await step(owner, "brief-wait", "bash_status", { job_id: id, cursor, wait_ms: 20 });
  assert.equal(observe.output.status, "running");
  assert.deepEqual(observe.output.chunks, []);
  assert.equal((await step(other, "foreign-read", "bash_status", { job_id: id })).ok, false);
  assert.equal((await step(other, "foreign-stop", "bash_stop", { job_id: id })).ok, false);
  const two = await step(owner, "start-second", "bash", {
    command: "sleep 25", background: true, timeoutMs: 30000,
  });
  assert.ok(two.ok);
  assert.notEqual(two.output.job_id, id);
  assert.ok((await step(owner, "stop-second", "bash_stop", { job_id: two.output.job_id })).ok);
  const stopped = await step(owner, "read-second", "bash_status", { job_id: two.output.job_id, wait_ms: 1000 });
  assert.equal(stopped.output.status, "cancelled");
  await owner.close();
  sessions.splice(sessions.indexOf(owner), 1);
  const reopened = await host.sessions.openSession(owner.actorId);
  sessions.push(reopened);
  let check = 0;
  const done = await until(
    () => step(reopened, `first-finished-${++check}`, "bash_status", { job_id: id, cursor, wait_ms: 1000 }),
    result => result.output?.status === "succeeded", "first survives stop and reconnect",
  );
  assert.equal(done.output.chunks.map(c => c.text).join(""), "second");
  assert.equal(await readFile(join(workspace, "launches"), "utf8"), "once\n");
  const stored = JSON.parse(await readFile(join(dir, "process-jobs", `${id}.json`), "utf8"));
  assert.equal(stored.chunks.map(c => c.text).join(""), "firstsecond");
  const final = await step(reopened, "foreground", "bash", { command: "printf foreground" });
  assert.equal(final.output.stdout, "foreground");
  const pending = await step(reopened, "crash-job", "bash", {
    command: "printf 'once\\n' >> crash-launches; sleep 10", background: true, timeoutMs: 12000,
  });
  assert.ok(pending.ok);
  await until(() => readFile(join(workspace, "crash-launches"), "utf8"), text => text === "once\n", "crash fixture started once");
  for (const session of sessions.splice(0)) await session.close();
  const crashed = once(daemon, "exit");
  daemon.kill("SIGKILL");
  await crashed;
  await shutdown();
  host = await connect();
  const control = await connectClient(sock);
  try {
    const recovered = await control.call("process.jobs.read", { actor_id: owner.actorId, job_id: id, after_seq: cursor });
    assert.equal(recovered.status, "succeeded");
    assert.equal(recovered.chunks.map(c => c.text).join(""), "second");
    const interrupted = await control.call("process.jobs.read", { actor_id: owner.actorId, job_id: pending.output.job_id });
    assert.equal(interrupted.status, "unknown");
    assert.equal(interrupted.log_gap, true);
    assert.equal(await readFile(join(workspace, "crash-launches"), "utf8"), "once\n");
  } finally {
    control.close();
  }
  console.log("Verified model-side start, short wait, cursor, cross-session denial, stop, reconnection, retained logs after restart and no replay on Kernel crash.");
} finally {
  await shutdown();
  await rm(dir, { recursive: true, force: true });
}
