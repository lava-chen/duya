// Bundled into a single approved ESM artifact by native Windows CI.
// The actual SDK path uses private inherited stdio; direct JS operations
// must fail even if the script bypasses the Kernel RPC interface.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import {spawnSync} from "node:child_process";
import {connectHarness} from "../index.mjs";
const harness=await connectHarness();
assert.equal(process.env.DUYA_TEST_HOST_SENTINEL,undefined);
assert.equal(process.env.DUYA_LEASE_TOKEN,undefined);
assert.equal(process.env.DUYA_HARNESS_TRANSPORT,undefined);
const boot=await harness.bootstrap();
assert.equal(boot.grants.length,0);
const msg=await harness.receive({timeoutMs:5000});
assert.equal(msg.payload.question,"LPAC actual SDK");
const denied=error=>["EACCES","EPERM"].includes(error.code);
assert.throws(()=>fs.readFileSync(msg.payload.private_file),denied);
assert.throws(()=>fs.writeFileSync(msg.payload.private_file,"changed"),denied);
assert.throws(()=>fs.openSync(new URL("./harness.mjs",import.meta.url),"r+"),denied);
assert.throws(()=>fs.writeFileSync(new URL("./bad-new.txt",import.meta.url),"bad",{flag:"wx"}),denied);
const network=await new Promise(resolve=>{
  const s=net.connect({host:"127.0.0.1",port:msg.payload.port});
  s.once("connect",()=>{s.destroy();resolve("connected")});
  s.once("error",e=>resolve(e.code));
  s.setTimeout(3000,()=>{s.destroy();resolve("local-test-timeout")});
});
assert(["EACCES","EPERM","ETIMEDOUT"].includes(network),network);
const child=spawnSync(process.execPath,["-e","process.exit(0)"],{stdio:"ignore",timeout:3000});
assert(child.error&&!(Number(child.pid)>0),"direct child spawn must be denied");
await assert.rejects(harness.invoke("/fs","read",{path:msg.payload.private_file}),/limited to diagnostic lifecycle/);
await assert.rejects(harness._call("actors.list",{}),/limited to diagnostic lifecycle/);
const result=await harness.commit({
  expectedCheckpointSeq:boot.checkpoint?.cp_seq??0,
  controlState:{answer:"LPAC actual SDK complete"},
  ackedSeqs:[msg.seq],
  terminal:true,
  events:[{event_type:"fixture.lpac",payload:{file_denied:true,stage_denied:true,loopback_denied:true,child_denied:true}}],
});
assert.equal(result.cp_seq,1);
await harness.close();
