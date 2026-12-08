import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {connectHarness} from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
import {createWriteTool} from "../../../agents/coding/dist/engine/tools/write.js";
import {createEditTool} from "../../../agents/coding/dist/engine/tools/edit.js";
import {readTextPage} from "../../../agents/coding/dist/engine/tools/read.js";
import {actionsByName} from "../../../agents/coordinator/dist/engine/native-tools.js";

const [failure,hostRoot]=process.argv.slice(2);
process.on("uncaughtExceptionMonitor",err=>writeFileSync(failure,err.stack??String(err)));
const kernel=await connectHarness();
const boot=await kernel.bootstrap();
const msg=await kernel.receive();
const pending=boot.checkpoint?.control_state?.pending;
const mode=pending?.mode??msg.payload.mode;
const pathFor=name=>"/workspace/"+name;
const edit=(k,input,key)=>createEditTool().execute(input,{kernel:k,idempotencyKey:key});
const write=(k,input,key)=>createWriteTool().execute(input,{kernel:k,idempotencyKey:key});
const read=async name=>(await readTextPage(kernel,{path:pathFor(name)})).output;
async function finish(data){
  const id="edit-"+kernel.actorId;
  await kernel.commit({expectedCheckpointSeq:boot.checkpoint?.cp_seq??0,ackedSeqs:[msg.seq],
    terminal:true,headEntryId:id,appendEntries:[{entry_id:id,parent_id:null,kind:"edit.result",data:{mode,...data}}]});
  await kernel.close();
}
if(pending){
  assert.equal(msg.payload.kind,"trap_resolved");
  let outcome;
  try{
    outcome=await kernel.invoke("/fs","write",pending.args,{idempotencyKey:pending.key,onTrap:"return_pending"});
  }catch(error){
    if(["stale","write-stale","write-create-race"].includes(mode)) assert.equal(error.code,"VERSION_CONFLICT");
    else if(mode==="deny") assert.ok(["TRAP_DENIED","CAPABILITY_DENIED"].includes(error.code),error.message);
    else throw error;
    await finish({rejected:true});
  }
  if(outcome){
    if(mode==="deny"){
      assert.match(String(outcome.effect_status),/denied/);
      await finish({rejected:true});
    }else{
      assert.equal(mode,"approve");
      assert.equal(outcome.output.bytes_written,6);
      const again=await kernel.invoke("/fs","write",pending.args,{idempotencyKey:pending.key,onTrap:"return_pending"});
      assert.deepEqual(again.output,outcome.output);
      await finish({applied:true});
    }
  }
}else if(["approve","deny","stale","write-stale","write-create-race"].includes(mode)){
  const file=pathFor(mode+".txt");
  const first=mode==="write-create-race" ? await write(kernel,{path:file,data:"created"},mode)
    : mode==="write-stale" ? await write(kernel,{path:file,data:"replaced",mode:"replace",version:(await read(mode+".txt")).version},mode)
    : await edit(kernel,{path:file,version:(await read(mode+".txt")).version,oldText:"old",newText:"after"},mode);
  assert.equal(first.kind,"trap_pending",first.error);
  await kernel.park({expectedCheckpointSeq:0,ackedSeqs:[msg.seq],
    controlState:{pending:{mode,args:first.args,key:first.idempotencyKey}},
    headEntryId:"ready-"+kernel.actorId,
    appendEntries:[{entry_id:"ready-"+kernel.actorId,parent_id:null,kind:"edit.ready",data:{mode}}],
    waitTraps:{trap_ids:[first.trapId],mode:"all"},
  });
  await kernel.close();
}else{
  const batch=await read("script.txt");
  assert.ok(batch.version);
  const output=await edit(kernel,{path:pathFor("script.txt"),version:batch.version,edits:[
    {oldText:"first\nold1",newText:"FIRST\nnew1"},{oldText:"old2",newText:"new2"},
  ]},"batch");
  assert.equal(output.ok,true,output.error);
  assert.equal(output.output.replacements,2);
  const superseded=await edit(kernel,{path:pathFor("script.txt"),version:batch.version,oldText:"untouched",newText:"unsafe"},"superseded");
  assert.equal(superseded.ok,false);
  assert.match(superseded.error,/changed/i);

  const checkpoint=[];
  const ctx={conn:kernel,key:"coordinator-versioned",project:{toolBatch:{}},checkpoint:async()=>checkpoint.push(1)};
  const coord=await actionsByName.get("read_file").run({path:pathFor("coordinator.txt")},ctx);
  const res=await actionsByName.get("edit_file").run({path:pathFor("coordinator.txt"),version:coord.version,oldText:"hello",newText:"world"},ctx);
  assert.equal(res.changed,true);
  assert.equal(res.replacements,1);
  assert.equal(checkpoint.length,1);
  await assert.rejects(actionsByName.get("edit_file").run({
    path:pathFor("coordinator.txt"),version:coord.version,oldText:"world",newText:"corrupt",
  },{...ctx,key:"stale-coordinator"}),/changed/i);
  const unchanged=await read("coordinator.txt");
  assert.equal(unchanged.data,"world\n");

  const cases=[
    {file:"duplicate.txt",oldText:"old",newText:"wrong",error:/multiple/},
    {file:"binary.txt",oldText:"old",newText:"wrong",error:/binary/i},
    {file:"linked.txt",oldText:"world",newText:"wrong",error:/symbolic/i},
    {file:"large.txt",oldText:"a",newText:"wrong",error:/1 MiB/},
  ];
  for(const c of cases){
    const p=await read(c.file);
    assert.ok(p.version);
    const out=await edit(kernel,{path:pathFor(c.file),version:p.version,oldText:c.oldText,newText:c.newText},c.file);
    assert.equal(out.ok,false);
    assert.match(out.error,c.error);
  }

  const atWrite=await read("between.txt");
  const concurrent={async invoke(resource,action,args,options){
    // Inject a host-side change between the genuine snapshot and write.
    if(action==="write") writeFileSync(join(hostRoot,"between.txt"),"user kept this\n");
    return kernel.invoke(resource,action,args,options);
  }};
  const rejected=await edit(concurrent,{path:pathFor("between.txt"),version:atWrite.version,oldText:"old",newText:"overwrite"},"between");
  assert.equal(rejected.ok,false);
  assert.match(rejected.error,/changed/);
  const newPath=pathFor("new/created.txt");
  const created=await write(kernel,{path:newPath,data:""}, "write-create");
  assert.equal(created.ok,true,created.error);
  const duplicate=await write(kernel,{path:newPath,data:"wrong"}, "write-always-reject");
  assert.equal(duplicate.ok,false);
  assert.match(duplicate.error,/already exists/);
  assert.equal((await read("new/created.txt")).data,"");
  const firstWrite=await read("write-existing.txt");
  const replacement=await write(kernel,{path:pathFor("write-existing.txt"),mode:"replace",data:"new contents\n",version:firstWrite.version},"replace");
  assert.equal(replacement.ok,true,replacement.error);
  const sourceChanged=await write(kernel,{path:pathFor("write-existing.txt"),mode:"replace",data:"wrong",version:firstWrite.version},"replace-stale");
  assert.equal(sourceChanged.ok,false);
  assert.match(sourceChanged.error,/changed/);
  const wrongScope=await write(kernel,{path:pathFor("new/wrong.txt"),mode:"replace",data:"wrong",version:firstWrite.version},"replace-missing");
  assert.equal(wrongScope.ok,false);
  const binary=await read("binary.txt");
  const binaryWrite=await write(kernel,{path:pathFor("binary.txt"),mode:"replace",data:"wrong",version:binary.version},"replace-binary");
  assert.equal(binaryWrite.ok,false);
  const ctxWrite={conn:kernel,key:"coordinator-write",project:{toolBatch:{}},checkpoint:async()=>checkpoint.push(2)};
  const coordWrite=await actionsByName.get("read_file").run({path:pathFor("coordinator.txt")},ctxWrite);
  const writeFileAction=actionsByName.get("write_file");
  const coordResult=await writeFileAction.run({
    path:pathFor("coordinator.txt"),mode:"replace",data:"coordinator rewrite\n",version:coordWrite.version,
  },ctxWrite);
  assert.equal(coordResult.bytes_written,20);
  assert.equal(checkpoint.filter(x=>x===2).length,1);
  const again=await writeFileAction.run({
    path:pathFor("coordinator.txt"),mode:"replace",data:"coordinator rewrite\n",version:coordWrite.version,
  },ctxWrite);
  assert.deepEqual(again,coordResult);
  assert.equal(checkpoint.filter(x=>x===2).length,1);
  await finish({passed:true});
}
