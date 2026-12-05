import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
const dir = await mkdtemp(join(tmpdir(), "duya-background-e2e-"));
const root = fileURLToPath(new URL("../../../", import.meta.url));
const { ensureLocalHost } = await import(root + "/packages/client/dist/host/index.js");
const { resolveCodingAgentHarness } = await import(root + "/agents/coding/dist/registration.js");
const { createLocalWorkspaceBinding } = await import(root + "/packages/client/dist/core/index.js");
const { buildCodingGrants } = await import(root + "/agents/coding/dist/permissions.js");
const bin = process.env.DUYA_KERNEL_BIN ?? join(root, "kernel/target/debug/duya-kerneld");
const daemon = spawn(bin, ["serve", "--data-dir", dir, "--socket", dir + "/kernel.sock"], {stdio:["ignore","ignore","pipe"]});
let stderr = "";
daemon.stderr.on("data", chunk => stderr += chunk);
let host;
function reply(content, tool, args) {
  const delta = tool ? { role:"assistant", tool_calls:[{ index:0, id:"call_"+tool, type:"function", function:{name:tool,arguments:JSON.stringify(args)} }] } : { role:"assistant", content };
  const wrap = (delta, finish_reason) => ({id:"fixture",object:"chat.completion.chunk",created:1,model:"fixture-vision",choices:[{index:0,delta,finish_reason}]});
  return new Response([wrap(delta,null),wrap({},tool?"tool_calls":"stop")].map(x=>"data: "+JSON.stringify(x)+"\n\n").join("")+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
}
async function until(fn, pred, desc) {
  let got;
  for(let i=0;i<160;i++) {
    try { got = await fn(); if(pred(got)) return got; } catch (e) { got = String(e); }
    await delay(100);
  }
  throw Error(desc+": "+JSON.stringify(got)+"\n"+stderr.slice(-6000));
}
let session;
let modelCalls = 0;
const workspace = join(dir, "workspace");
const command = "sleep 5; printf 'DUYA_BACKGROUND_OUTPUT\\n'";
const inbox = (snapshot) => snapshot.entries.filter(entry => entry.kind === "coding.inbox.item").map(entry => entry.data);
try {
  await mkdir(workspace);
  await until(() => stat(dir + "/kernel.sock"), Boolean, "daemon");
  host = await ensureLocalHost({
    dataDir: dir, ephemeral: true, harnesses: [resolveCodingAgentHarness()],
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "fixture-vision", apiKey: "fixture-only" }],
    fetchImpl: async (_url, init) => {
      modelCalls++;
      const { messages } = JSON.parse(init.body);
      const result = messages.find(m => m.role === "tool");
      if (!result) return reply(null, "bash", { command, background: true, timeoutMs: 15000 });
      assert.match(result.content, /"status"\s*:\s*"running"/);
      assert.doesNotMatch(result.content, /DUYA_BACKGROUND_OUTPUT/);
      return reply("BASH_SUBMITTED");
    },
  });
  const actor = await host.sessions.createSession({
    harnessSpec: { type: "template", name: host.defaultHarnessName },
    protocol: "duya.coding/v1", traits: ["duya.conversation/v1", "duya.interaction/v1", "duya.artifacts/v1"],
    environment: createLocalWorkspaceBinding(workspace, "workspace"),
    mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
    grants: buildCodingGrants("ask"),
  });
  session = await host.sessions.openSession(actor.actor_id);
  const fetchEntries = () => host.client.actors.entries({ actor_id: actor.actor_id, limit: 50 });
  await session.send({ kind: "user_msg", content: [{ type: "text", text: "background fixture" }] });
  const trap = await until(() => session.store.getSnapshot().pendingTraps[0], Boolean, "approval before start");
  assert.equal(trap.action, "run");
  assert.deepEqual(inbox(await fetchEntries()), []);
  await session.approveTrap(trap.trap_id);
  const submitted = await until(fetchEntries, snapshot => JSON.stringify(snapshot).includes("BASH_SUBMITTED"), "agent continues while job runs");
  const [started] = inbox(submitted);
  assert.equal(started?.status, "running");
  assert.equal(started.command, command);
  assert.equal(modelCalls, 2);
  await session.close();
  session = undefined;
  const completed = await until(fetchEntries, snapshot => inbox(snapshot).some(item => item.status === "succeeded"), "terminal notification after disconnect");
  const terminal = inbox(completed).filter(item => item.status === "succeeded");
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].id, started.id);
  assert.match(terminal[0].detail, /Exit code 0/);
  assert.doesNotMatch(terminal[0].detail, /DUYA_BACKGROUND_OUTPUT/);
  assert.equal(terminal[0].jobId, started.jobId);
  session = await host.sessions.openSession(actor.actor_id);
  await until(() => session.store.getSnapshot(), snapshot => inbox(snapshot).some(item => item.id === started.id && item.status === "succeeded"), "reconnected client replays inbox");
  const logs = await session.processJobs.read(started.jobId, 0);
  assert.equal(logs.status, "succeeded");
  assert.ok(logs.chunks.some(chunk => chunk.text.includes("DUYA_BACKGROUND_OUTPUT")));
  assert.equal((await session.processJobs.read(started.jobId, logs.next_seq)).chunks.length, 0);
  await delay(350);
  assert.equal(modelCalls, 2, "completion must not trigger another model call");
  console.log("Verified real Kernel: approval, nonblocking Bash, durable result after disconnect, no model wake.");
} finally {
  await session?.close();
  await host?.dispose();
  if (daemon.exitCode === null) { daemon.kill("SIGTERM"); await once(daemon, "exit"); }
  await rm(dir, { recursive: true, force: true });
}
