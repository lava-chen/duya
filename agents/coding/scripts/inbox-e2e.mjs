import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
const dir = await mkdtemp(join(tmpdir(), "duya-subagent-e2e-"));
const root = fileURLToPath(new URL("../../../", import.meta.url));
const { ensureLocalHost } = await import(root + "/packages/client/dist/host/index.js");
const { resolveCodingAgentHarness } = await import(root + "/agents/coding/dist/registration.js");
const { buildCodingGrants } = await import(root + "/agents/coding/dist/permissions.js");
const bin = process.env.DUYA_KERNEL_BIN ?? join(root, "kernel/target/debug/duya-kerneld");
const daemon = spawn(bin, ["serve", "--data-dir", dir, "--socket", dir + "/kernel.sock"], {stdio:["ignore","ignore","pipe"]});
let stderr = "";
daemon.stderr.on("data", chunk => stderr += chunk);
let host;
let release;
let entered = 0;
let resumed = 0;
let gate = new Promise(resolve => release = resolve);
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
try {
  await until(()=>stat(dir+"/kernel.sock"),Boolean,"daemon");
  host=await ensureLocalHost({dataDir:dir, ephemeral:true, harnesses:[resolveCodingAgentHarness()],
    profiles:[{id:"default",protocol:"openai",upstreamModel:"fixture-vision",apiKey:"fixture-only"}],
    fetchImpl:async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      const user = JSON.stringify(messages.filter(m=>m.role==="user"));
      const tools = messages.filter(m=>m.role==="tool");
      if (user.includes("child fixture marker")) {
        ++entered;
        await gate;
        return reply("CHILD_FINALE_FIXTURE");
      }
      if (tools.some(m=>m.tool_call_id==="call_wait_agent")) {
        ++resumed;
        assert.match(JSON.stringify(tools),/CHILD_FINALE_FIXTURE/);
        return reply("PARENT_RESUMED_FIXTURE");
      }
      if (tools.some(m=>m.tool_call_id==="call_spawn_agent")) {
        const child = JSON.parse(tools.find(m => m.tool_call_id === "call_spawn_agent").content);
        assert.match(child.child_actor_id, /^act_/);
        assert.match(child.task_id, /^task_/);
        return reply(null, "wait_agent", { mode: "all", targets: [{
          child_actor_id: child.child_actor_id, task_id: child.task_id,
        }] });
      }
      return reply(null,"spawn_agent",{prompt:"child fixture marker"});
    },
  });
  const start = async () => {
    const actor = await host.sessions.createSession({
    harnessSpec:{type:"template",name:host.defaultHarnessName},
    protocol:"duya.coding/v1", traits:["duya.conversation/v1","duya.interaction/v1","duya.artifacts/v1"],
    mounts:[], grants:buildCodingGrants("ask"),
  });
    await host.client.channels.send({actor_id:actor.actor_id,priority:"normal",idempotency_key:"fixture-user",payload:{kind:"user_msg",content:[{type:"text",text:"parent fixture"}]}});
    return actor.actor_id;
  };
  const actorId = await start();
  const observe=async(id=actorId)=> (await host.client.actors.get(id)).actor;
  await until(observe,x=>x.status==="PARKED" && entered>0,"parent waiting; child blocked");
  assert.equal(resumed,0);
  release();
  const entries=await until(()=>host.client.actors.entries({actor_id:actorId,limit:50}),x=>JSON.stringify(x).includes("PARENT_RESUMED_FIXTURE"),"parent resumes");
  assert.equal(resumed,1);
  const all=await host.client.actors.list({parent_actor_id:actorId});
  assert.equal(all.actors.length,1);
  assert.equal(all.actors[0].status,"TERMINATED");
  assert.match(JSON.stringify(entries),/CHILD_FINALE_FIXTURE/);
  const reports = entries.entries.filter(entry => entry.kind === "conversation.tool_result" &&
    entry.data.toolName === "wait_agent");
  assert.equal(reports.length, 1);
  assert.ok(reports[0].data.output.results.some(result =>
    result.status === "completed" && result.summary.includes("CHILD_FINALE_FIXTURE")));
  console.log("Verified Coding parent parks, real Kernel receives child terminal result, and parent resumes once.");

  gate = new Promise(resolve => release = resolve);
  const cancelledParent = await start();
  await until(() => observe(cancelledParent), row => row.status === "PARKED" && entered === 2, "second parent parked");
  await host.client.actors.cancel(cancelledParent, "test cancellation while waiting");
  await until(() => host.client.actors.entries({actor_id:cancelledParent,limit:50}),
    result => JSON.stringify(result).includes("cancelled"), "waiting parent records cancellation");
  release();
  await until(() => host.client.actors.list({parent_actor_id:cancelledParent}),
    result => result.actors[0]?.status === "TERMINATED", "cancelled parent's child is terminal");
  await delay(300);
  assert.equal(resumed, 1);
  const cancelledEntries = await host.client.actors.entries({actor_id:cancelledParent,limit:50});
  assert.doesNotMatch(JSON.stringify(cancelledEntries), /PARENT_RESUMED_FIXTURE/);
  console.log("Verified cancelling the wait does not start a continuation.");
} finally {
  release();
  await host?.dispose();
  if (daemon.exitCode===null) {daemon.kill("SIGTERM"); await once(daemon,"exit");}
  await rm(dir,{recursive:true,force:true});
}
