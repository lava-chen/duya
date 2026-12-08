import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {connectHarness} from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
import {searchWorkspace} from "../../../agents/coding/dist/engine/tools/grep.js";
import {readTextPage} from "../../../agents/coding/dist/engine/tools/read.js";
import {CASES} from "./grep-filter-tasks.mjs";

process.on("uncaughtExceptionMonitor",error=>{
  if(process.argv[2]) writeFileSync(process.argv[2],error.stack??String(error));
});
const kernel=await connectHarness();
const boot=await kernel.bootstrap();
const msg=await kernel.receive();
const rounds=3;
const results=[];
for(let round=0;round<rounds;round++) {
  for(const task of CASES) {
    for(const filtered of round%2===0?[false,true]:[true,false]) {
      let reads=0, dirPages=0;
      const meter={invoke(resource,action,args,opts) {
        assert.equal(resource,"/fs");
        assert.ok(action==="read"||action==="readdir");
        if(action==="read") reads++; else dirPages++;
        return kernel.invoke(resource,action,args,opts);
      }};
      const runId=`${round}:${task.id}:${filtered}`;
      const start=performance.now();
      const output=await searchWorkspace(meter,{
        query:task.query,path:task.path,maxMatches:5,...(filtered?{glob:task.glob}:{}),
      },{idempotencyKey:runId});
      const elapsedMs=performance.now()-start;
      const top=[];
      const gold=output.matches.findIndex(m=>m.path==="/workspace/"+task.gold && m.text?.includes(task.evidence));
      let verified=false;
      if(gold>=0){
        const match=output.matches[gold];
        const exact=await readTextPage(kernel,{path:match.path,startLine:match.line,endLine:match.line},{idempotencyKey:runId+":verify"});
        verified=exact.output.startLine===match.line && exact.output.data.includes(task.evidence);
        assert.equal(verified,true,"Search evidence must agree with Read");
      }
      for(const hit of output.matches) top.push({path:hit.path,line:hit.line});
      results.push({
        id:task.id,round,arm:filtered?"filtered":"baseline",reads,dirPages,elapsedMs,
        scanBytes:output.scannedBytes,resultBytes:Buffer.byteLength(JSON.stringify(output)),
        partial:output.partial,reasons:output.reasons??[],goldRank:verified?gold+1:null,top,
      });
    }
  }
}
// Post-hoc diagnostic prompted by duplicate line hits in the fixed A/B.
// Keep the original result untouched. Search the same term; Read one page
// from each distinct candidate instead of refining the term with gold hints.
const task=CASES.find(row=>row.id==="read-page-wire");
const diagnostic=[];
for(let round=0;round<rounds;round++) {
  const id=`diversity:${round}`;
  const output=await searchWorkspace(kernel,{
    query:task.query,path:task.path,glob:task.glob,mode:"files",maxMatches:5,
  },{idempotencyKey:id});
  let goldRank=null;
  let followUpReads=0;
  for(const hit of output.matches) {
    const page=await readTextPage(kernel,{path:hit.path,startLine:1},{idempotencyKey:`${id}:${followUpReads}`});
    followUpReads++;
    if(hit.path==="/workspace/"+task.gold&&page.output.data.includes(task.evidence)) {
      goldRank=followUpReads;
      break;
    }
  }
  diagnostic.push({round,goldRank,followUpReads,paths:output.matches.map(x=>x.path)});
}
const id="grep-filter-eval-"+kernel.actorId;
await kernel.commit({expectedCheckpointSeq:boot.checkpoint?.cp_seq??0,ackedSeqs:[msg.seq],
  terminal:true,headEntryId:id,appendEntries:[{entry_id:id,parent_id:null,kind:"grep.filter.eval",data:{results,diagnostic}}]});
await kernel.close();
