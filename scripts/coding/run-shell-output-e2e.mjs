// Real Fedora daemon and bwrap; model calls are replaced with fixed tool inputs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const root = await mkdtemp(join(tmpdir(),"duya-shell-output-"));
const workspace = join(root,"workspace");
const socket = join(root,"kernel.sock");
const fixture = fileURLToPath(new URL("./fixtures/shell-output.mjs",import.meta.url));
let stderr = "";
let daemon;
let exited;
let client;
await mkdir(workspace);
async function until(read, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const value=await read();
    if(value) return value;
    await delay(25);
  }
  throw new Error("Timed out waiting for shell acceptance:\n"+stderr);
}
async function startDaemon() {
  daemon=spawn(fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld",import.meta.url)),[
    "serve","--data-dir",join(root,"data"),"--socket",socket,
  ],{stdio:["ignore","ignore","pipe"]});
  exited=new Promise(resolve=>daemon.once("exit",resolve));
  daemon.stderr.setEncoding("utf8").on("data",chunk=>{stderr+=chunk;});
  client=await until(()=>connectClient(socket).catch(()=>null));
}
async function start(mode, payload = {}) {
  const {actor_id}=await client.actors.spawn({
    harness_spec:{type:"template",name:"shell-output"},
    idempotency_key:mode,mounts:[{virtual_path:"/workspace",host_path:workspace,mode:"read_write"}],
    grants:mode === "foreign" ? [] : [{resource_pattern:"/process",actions:["run"],policy:["approve","deny"].includes(mode)?"ask":"allow",constraints:{}}],
    ...(mode!=="legacy" ? {environment:{
      environment:{kind:"local",id:"local:default"},
      workspace:{roots:[{path:workspace,mode:"read_write"}],cwd:workspace,alias:"/workspace"},profile:"workspace",
    }} : {}),
  });
  await client.channels.send({actor_id,payload:{mode,...payload},priority:"normal",idempotency_key:"start"});
  return actor_id;
}
async function startCoding(mode) {
  const {actor_id}=await client.actors.spawn({
    harness_spec:{type:"template",name:"coding-shell-"+mode},
    idempotency_key:"coding-shell-"+mode,
    mounts:[{virtual_path:"/workspace",host_path:workspace,mode:"read_write"}],
    grants:[{resource_pattern:"/process",actions:["run"],policy:"allow",constraints:{}},
      {resource_pattern:"/models/default",actions:["complete"],policy:"allow",constraints:{}}],
    ...(mode==="crash" ? {} : {environment:{
      environment:{kind:"local",id:"local:default"},
      workspace:{roots:[{path:workspace,mode:"read_write"}],cwd:workspace,alias:"/workspace"},profile:"workspace",
    }}),
  });
  await client.channels.send({actor_id,payload:{kind:"user_msg",content:[{type:"text",text:"Verify shell continuation."}]},priority:"normal",idempotency_key:"start"});
  return actor_id;
}
const readEntries=async actor_id => (await client.actors.entries({actor_id})).entries;
const turns=entries => entries.filter(entry=>entry.kind==="conversation.assistant_turn");
const readEntry=async (actor_id,kind)=>until(async()=>(await client.actors.entries({actor_id})).entries.find(e=>e.kind===kind));
try {
  await startDaemon();
  await client.harnesses.register("shell-output",{type:"command",program:process.execPath,args:[fixture],cwd:null,env:{}});
  for (const mode of ["legacy","sandbox"]) {
    const record=await readEntry(await start(mode),"shell.result");
    assert.deepEqual(record.data,{mode,passed:true});
    process.stdout.write(`[PASS] ${mode}: empty/small UTF-8, dual streams, large tails, timeout and exit status\n`);
  }
  process.stdout.write("[PASS] managed Coding and Coordinator, cursor pages, same-ID yield and cancel\n");
  await delay(1400);
  await assert.rejects(access(join(workspace,"child-leak-marker")), {code:"ENOENT"});
  process.stdout.write("[PASS] cancellation prevents an already-started child from writing later\n");
  for (const mode of ["approve","deny"]) {
    const actor = await start(mode);
    const file = join(workspace,mode==="approve"?"approved-marker":"denied-marker");
    const trap = await until(async()=> (await client.traps.list(actor,"OPEN")).traps[0]);
    await assert.rejects(access(file),{code:"ENOENT"});
    await (mode==="approve" ? client.traps.approve(trap.trap_id) : client.traps.deny(trap.trap_id));
    const {data}=await readEntry(actor,"shell.approval");
    assert.deepEqual(data,{mode,decision:mode});
    if(mode==="approve") assert.equal(await readFile(file,"utf8"),"exactly-once");
    else await assert.rejects(access(file),{code:"ENOENT"});
  }
  process.stdout.write("[PASS] real approval and denial gate side effects; approval replay is once-only\n");
  const subscriber = await start("notify");
  const {data:receipt} = await readEntry(subscriber,"shell.notification");
  assert.equal(receipt.exit,19);
  assert.match(receipt.jobId,/^job_/);
  process.stdout.write("[PASS] a completed background job wakes the parked owner with its authentic receipt\n");
  const codingFixture = fileURLToPath(new URL("./fixtures/coding-shell-continuations.mjs",import.meta.url));
  for (const mode of ["wait","detached","crash"]) {
    await client.harnesses.register("coding-shell-"+mode,{
      type:"command",program:process.execPath,args:[codingFixture,mode],cwd:null,env:{},
    });
  }
  const waiter=await startCoding("wait");
  const detached=await startCoding("detached");
  for (const [id,marker,count] of [[waiter,"waited-shell-resumed-once",3],[detached,"detached-shell-did-not-request-wait",2]]) {
    await until(async()=>JSON.stringify(turns(await readEntries(id))).includes(marker));
    await until(async()=>(await readEntries(id)).some(e=>e.kind==="coding.inbox.item" && e.data.status==="failed"));
    assert.equal(turns(await readEntries(id)).length,count);
  }
  const waited=(await readEntries(waiter)).filter(e=>e.kind==="conversation.tool_result" && e.data.toolName==="bash_wait");
  assert.equal(waited.length,1);
  assert.equal(waited[0].data.output.exit_code,19);
  process.stdout.write("[PASS] real Coding Actor wakes one opt-in wait; ordinary completion stays Inbox-only\n");

  const crashing=await startCoding("crash");
  await until(()=>readFile(join(workspace,"blocking-crash-marker"),"utf8").catch(()=>null));
  const owner=await start("restart");
  const {data:job}=await readEntry(owner,"shell.job");
  await until(()=>readFile(join(workspace,"restart-marker"),"utf8").catch(()=>null));
  const foreign=await start("foreign",{targetJob:job.job_id});
  const {data:foreignResult}=await readEntry(foreign,"shell.foreign");
  assert.deepEqual(foreignResult,{readDenied:true,stopDenied:true,waitDenied:true});
  assert.equal((await client.call("process.jobs.read",{actor_id:owner,job_id:job.job_id,after_seq:0})).status,"running");
  process.stdout.write("[PASS] a different actor cannot read, wait for, or cancel a known job ID\n");
  client.close();
  daemon.kill("SIGKILL");
  await exited;
  // The old daemon may leave a stale Unix socket inode behind.
  await rm(socket,{force:true});
  await rm(socket+".h",{force:true});
  await startDaemon();
  const outcome=await client.call("process.jobs.read",{actor_id:owner,job_id:job.job_id,after_seq:0});
  assert.equal(outcome.status,"unknown");
  assert.equal(await readFile(join(workspace,"restart-marker"),"utf8"),"once");
  await client.harnesses.register("coding-shell-crash",{
    type:"command",program:process.execPath,args:[codingFixture,"crash"],cwd:null,env:{},
  });
  // An unrelated control message is sufficient to wake a parked Actor after
  // restart. The checkpoint still has the original, pending Bash call.
  await client.channels.send({actor_id:crashing,payload:{kind:"test_wake"},priority:"control",idempotency_key:"wake-after-crash"});
  await until(async()=>JSON.stringify(turns(await readEntries(crashing))).includes("blocked-shell-UNKNOWN-reached-model"), 25_000);
  assert.equal(await readFile(join(workspace,"blocking-crash-marker"),"utf8"),"once");
  const crashedResult=(await readEntries(crashing)).filter(e=>e.kind==="conversation.tool_result" && e.data.toolName==="bash");
  assert.equal(crashedResult.length,1);
  assert.equal(crashedResult[0].data.output.status,"unknown");
  const {effects} = await client.call("effects.list",{actor_id:crashing});
  const shellEffects = effects.filter(effect=>effect.resource==="/process" && effect.action==="run");
  assert.deepEqual(shellEffects.map(({status,attempt_count,retryable})=>({status,attempt_count,retryable})),
    [{status:"UNKNOWN",attempt_count:1,retryable:false}]);
  process.stdout.write("[PASS] real Coding Actor reports UNKNOWN after a blocking shell writes once before SIGKILL, without replay\n");
  process.stdout.write("[PASS] daemon restart marks active job unknown without re-executing\n");
} finally {
  client?.close();
  daemon?.kill("SIGTERM");
  await exited;
  await rm(root,{recursive:true,force:true});
}
