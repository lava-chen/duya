import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, mkdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
const dir = await mkdtemp(join(tmpdir(), "duya-process-controls-e2e-"));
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
const sessions = [];
const modelCalls = new Map();
const workspace = join(dir, "workspace");
const commands = {
  detach: "printf 'once\\n' >> launches; printf 'first\\n'; sleep 5; printf 'second\\n'",
  cancel: "sleep 30; printf 'should not finish\\n'",
  foreground: "printf 'foreground output\\n'",
};
const resultEntries = entries => entries.filter(entry => entry.kind === "coding.inbox.item").map(entry => entry.data);
try {
  await mkdir(workspace);
  await until(() => stat(dir + "/kernel.sock"), Boolean, "daemon");
  host = await ensureLocalHost({
    dataDir: dir, ephemeral: true, harnesses: [resolveCodingAgentHarness()],
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "fixture-vision", apiKey: "fixture-only" }],
    fetchImpl: async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      const content = messages.find(m => m.role === "user")?.content;
      const scenario = typeof content === "string" ? content :
        Array.isArray(content) ? content.find(part => part.type === "text" && Object.hasOwn(commands, part.text))?.text : "";
      assert.ok(Object.hasOwn(commands, scenario), String(scenario));
      modelCalls.set(scenario, (modelCalls.get(scenario) ?? 0) + 1);
      if (!messages.some(m => m.role === "tool")) {
        return reply(null, "bash", { command: commands[scenario], timeoutMs: 35000 });
      }
      return reply(scenario + " finished");
    },
  });
  const open = async name => {
    const actor = await host.sessions.createSession({
      harnessSpec: { type: "template", name: host.defaultHarnessName },
      protocol: "duya.coding/v1", traits: ["duya.conversation/v1", "duya.interaction/v1", "duya.artifacts/v1"],
      environment: createLocalWorkspaceBinding(workspace, "workspace"),
      mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
      grants: buildCodingGrants("auto-approve"),
    });
    const session = await host.sessions.openSession(actor.actor_id);
    sessions.push(session);
    if (name) await session.send({ kind: "user_msg", content: [{ type: "text", text: name }] });
    return session;
  };
  const actorEntries = session => host.client.actors.entries({ actor_id: session.actorId, limit: 50 });
  const jobEntries = async session => resultEntries((await actorEntries(session)).entries);
  const started = session => until(async () => (await jobEntries(session)).find(item => item.status === "running"), Boolean, "find foreground job");
  const other = await open();
  const detach = await open("detach");
  const first = await started(detach);
  assert.equal(first.detached, false);
  assert.equal(modelCalls.get("detach"), 1);
  const log = await until(() => detach.processJobs.read(first.jobId), row => row.chunks.some(chunk => chunk.text.includes("first")), "live stdout");
  assert.equal(log.status, "running");
  assert.equal((await detach.processJobs.read(first.jobId, log.next_seq)).chunks.length, 0);
  await assert.rejects(other.processJobs.read(first.jobId));
  await assert.rejects(other.processJobs.cancel(first.jobId));
  await detach.processJobs.detach(first.jobId);
  const toolResult = await until(async () => (await actorEntries(detach)).entries.find(entry => entry.kind === "conversation.tool_result"), Boolean, "detached tool result");
  assert.deepEqual(toolResult.data.output, { job_id: first.jobId, status: "running", detached: true });
  const done = await until(() => detach.processJobs.read(first.jobId, log.next_seq), row => row.status === "succeeded", "background process finishes");
  assert.equal(done.detached, true);
  assert.ok(done.chunks.some(chunk => chunk.text.includes("second")));
  assert.equal(await readFile(join(workspace, "launches"), "utf8"), "once\n");

  const cancel = await open("cancel");
  const second = await started(cancel);
  await cancel.processJobs.cancel(second.jobId);
  await until(() => cancel.processJobs.read(second.jobId), row => row.status === "cancelled", "single job stops");
  assert.equal((await detach.processJobs.read(first.jobId)).status, "succeeded");
  const stopped = await until(async () => (await actorEntries(cancel)).entries.find(entry => entry.kind === "conversation.tool_result"), Boolean, "cancelled result resolves Bash");
  assert.equal(stopped.data.ok, false);

  const foreground = await open("foreground");
  const finished = await until(async () => (await actorEntries(foreground)).entries.find(entry => entry.kind === "conversation.tool_result"), Boolean, "normal command remains in foreground");
  assert.equal(finished.data.output.exit_code, 0);
  assert.match(finished.data.output.stdout, /foreground output/);
  await until(() => modelCalls.get("foreground"), count => count === 2, "foreground returns to model");
  await until(() => modelCalls.get("detach"), count => count === 2, "detach returns to same model turn");
  await until(() => modelCalls.get("cancel"), count => count === 2, "stop reports to same foreground turn");
  await delay(300);
  assert.equal(modelCalls.get("detach"), 2, "background completion must not start a turn");
  assert.equal(modelCalls.get("cancel"), 2, "stop must not start a separate turn");
  assert.equal(modelCalls.get("foreground"), 2, "foreground mailbox must not start a turn");
  console.log("Verified live output cursors, same-ID detach, ownership checks, individual stop, and foreground completion on a real Kernel.");
} finally {
  for (const session of sessions) await session.close();
  await host?.dispose();
  if (daemon.exitCode === null) { daemon.kill("SIGTERM"); await once(daemon, "exit"); }
  await rm(dir, { recursive: true, force: true });
}
