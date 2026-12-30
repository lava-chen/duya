import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { connectOwnedStdioPreflight } from "../index.mjs";

function childFixture(script) {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  return child;
}

test("owned stdio accepts split correlated replies and rejects unexpected receipts", { timeout: 8000 }, async t => {
  const child = childFixture(`
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", raw => {
      const call = JSON.parse(raw);
      const reply = JSON.stringify({ frame:"reply", id:call.op === "bad" ? "wrong-id" : call.id, ok:true, result:"测" }) + "\\n";
      const bytes = Buffer.from(reply);
      const stop = bytes.indexOf(Buffer.from("测")) + 1;
      process.stdout.write(bytes.subarray(0, stop));
      process.stdout.write(bytes.subarray(stop));
    });
  `);
  t.after(() => child.kill());
  const client = await connectOwnedStdioPreflight(child);
  assert.deepEqual(await Promise.all([client.health(), client.health()]), ["测", "测"]);
  await assert.rejects(client.call("bad"), /connection closed/);
});

const kerneld = process.env.DUYA_NATIVE_OWNER_PREFLIGHT;
test("actual Windows owner stdio carries multiple SDK requests on one trusted child", { skip: process.platform !== "win32" || !kerneld, timeout: 45000 }, async t => {
  const parent = await mkdtemp(join(process.env.LOCALAPPDATA, "duya-sdk-owner-"));
  const state = join(parent, "new state – SDK");
  const child = spawn(kerneld, ["windows-owner-stdio-preflight", "--data-dir", state], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
  const finished = once(child, "exit");
  t.after(async () => { if (child.exitCode === null) child.kill(); await finished; await rm(parent, { recursive: true, force: true }); });
  const client = await connectOwnedStdioPreflight(child);
  const [a,b] = await Promise.all([client.health(), client.health()]);
  assert.equal(a.version, b.version);
  assert.deepEqual(a.capabilities, []);
  assert.deepEqual(b.capabilities, []);
  await assert.rejects(client.actors.spawn({}), error => error.code === "CAPABILITY_DENIED");
  assert((await stat(join(state, "kernel.db"))).isFile());
  client.close();
  const [code] = await finished;
  assert.equal(code, 0, stderr);
});

test("owned stdio routes correlated exact watch pushes and fails closed on late unbound push", { timeout: 8000 }, async t => {
  const child = childFixture(`
    const rl=require("node:readline").createInterface({input:process.stdin});
    const send=(frame)=>process.stdout.write(JSON.stringify(frame)+"\\n");
    rl.on("line",raw=>{
      const call=JSON.parse(raw);
      if(call.op==="journal.watch"){
        send({frame:"reply",id:call.id,ok:true,result:{subscription_id:"sub"}});
        send({frame:"push",kind:"journal_event",subscription_id:"sub",event:{actor_id:"actor",seq:1}});
        send({frame:"push",kind:"delta",actor_id:"actor",call_id:"c1",chunk_index:0,data:{text:"fixture"}});
      }else if(call.op==="journal.unwatch"){
        send({frame:"reply",id:call.id,ok:true,result:{ok:true}});
        setTimeout(()=>send({frame:"push",kind:"journal_event",subscription_id:"sub",event:{actor_id:"actor",seq:2}}),10);
      }
    });
  `);
  t.after(()=>child.kill());
  const client=await connectOwnedStdioPreflight(child);
  const events=[], deltas=[];
  const watch=await client.journal.watch({actor_id:"actor",from_seq:0,include_ephemeral:true},{
    onEvent:event=>events.push(event.seq),onDelta:event=>deltas.push(event.data.text),
  });
  assert.equal(watch.subscriptionId,"sub");
  // Allow asynchronous split OS pipe chunks to reach the SDK.
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.deepEqual(events,[1]);
  assert.deepEqual(deltas,["fixture"]);
  const closed=new Promise(resolve=>client.onClose(resolve));
  await watch.unwatch();
  await closed;
  assert.deepEqual(events,[1]);
  await assert.rejects(client.health(),/closed/);
});
