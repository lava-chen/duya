// Intentional fail-closed test. Run only through gnome_input_readiness.rs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { connectClient } from "@duya-ai/client-sdk";
import { connectHarness } from "@duya-ai/harness-sdk";
import { LiveHarnessLoop } from "../../agents/live/dist/engine/actor.js";
import { activateLivePlugin } from "../../agents/live/dist/plugin.js";

const noMonitor="desktop input is disabled because no physical preemption monitor is active";
if(process.argv[2]==="--actor"){
  const conn=await connectHarness();
  try {
    const loop=new LiveHarnessLoop(conn);
    await loop.initialize();
    const message=await conn.receive({timeoutMs:6000});
    assert.equal(message.payload.kind,"gnome.qa");
    const checks=[];
    for (const req of [{action:"click",target_point:[160,120]},
      {action:"type_text",target_element_id:"qa-search",text:"hello"}]) {
      try {
        await loop.invokeGuarded("/ext/desktop/semantic","execute",
          {...req,fence:{session_id:"qa_missing_lease",expected_control_gen:1}},`gnome.qa.${req.action}`);
        checks.push({action:req.action,unexpected_success:true});
      } catch (e) {
        checks.push({action:req.action,code:e.code,exact_provider_deny:e.message.includes(noMonitor)});
      }
    }
    await conn.commit({expectedCheckpointSeq:loop.currentCheckpointSeq,ackedSeqs:[message.seq],terminal:true,
      headEntryId:"gnome.qa",appendEntries:[{entry_id:"gnome.qa",parent_id:null,kind:"gnome.qa",data:{checks}}]});
  } finally { await conn.close(); }
} else {
  const [, , dir, descriptors]=process.argv;
  if(!dir||!descriptors) throw new Error("Run with the Rust QA launcher");
  const socket=join(dir,"kernel.sock");
  const kernel=spawn(fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld",import.meta.url)),
    ["serve","--socket",socket,"--data-dir",join(dir,"kernel-state"),"--sandbox","enforce"],{stdio:["ignore","ignore","inherit"]});
  const exited=once(kernel,"exit");
  let client,plugin;
  async function until(fn) {
    for(let i=0;i<180;i++){
      if(kernel.exitCode!==null) throw new Error("Kernel exited");
      const result=await fn();
      if(result) return result;
      await delay(30);
    }
    throw new Error("Kernel QA timed out");
  }
  try {
    client=await until(()=>connectClient(socket).catch(()=>null));
    plugin=await activateLivePlugin({
      startNativeProvider:async()=>({descriptors:JSON.parse(descriptors),async close(){}}),
      registerProvider:args=>client.resources.registerProvider(args),
      unregisterProvider:path=>client.resources.unregisterProvider(path),
    },{socketPath:join(dir,"gnome.sock")});
    const {actor_id}=await client.actors.spawn({
      harness_spec:{type:"command",program:process.execPath,args:[fileURLToPath(import.meta.url),"--actor"],env:{}},
      idempotency_key:"gnome-preflight",mounts:[],grants:[
        {resource_pattern:"/ext/desktop/semantic",actions:["execute"],policy:"allow",constraints:{},expires_at_ms:null},
      ],
    });
    await client.channels.send({actor_id,priority:"normal",idempotency_key:"gnome.qa",payload:{kind:"gnome.qa"}});
    const entry=await until(async()=>(await client.actors.entries({actor_id})).entries.find(e=>e.kind==="gnome.qa"));
    assert.deepEqual(entry.data.checks,["click","type_text"].map(action=>({action,code:"CAPABILITY_DENIED",exact_provider_deny:true})));
    console.log("PASS: production GNOME provider refused both click and type hello before opening a Portal or emitting input.");
  } finally {
    try { await plugin?.close(); } finally { client?.close();kernel.kill("SIGTERM");await exited; }
  }
}
