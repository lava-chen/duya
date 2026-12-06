import test from 'node:test';
import assert from 'node:assert/strict';
import { comparePair, order, score, search, tally } from './metrics.mjs';
import { pilot } from './pilot.mjs';

test('exact scoring recognizes preregistered traps and rejects partials',()=>{
  const task={expected:{a:0,b:['x','y']},traps:[{label:'revoked_claim',fields:{a:1}}]};
  assert.equal(score(task,{b:['x','y'],a:0}).correct,true);
  assert.equal(score(task,{a:1,b:['x','y']}).outcome,'revoked_claim');
  assert.equal(score(task,{a:0,b:['y','x']}).correct,false);
  assert.equal(score(task,{a:0}).correct,false);
});
test('keyword rank returns stable references with timestamps, not observations',()=>{
  const row={session_id:'s',entry_id:'e',observed_at:'2026-01-01',text:'one two',observation:{preferred:true}};
  assert.deepEqual(search([row],'two TWO'),[{session_id:'s',entry_id:'e',observed_at:'2026-01-01',text:'one two'}]);
  assert.deepEqual(search([row],'three'),[]);
});
test('usage preserves explicit zero and missing values, and recovery uses positive savings only',()=>{
  assert.deepEqual(tally([{tokens:{input:40,output:10,total:50,cached:0}}]),{input:40,output:10,total:50,cached:0,cacheable:null});
  assert.equal(tally([{tokens:{cached:0}},{tokens:{cached:null}}]).cached,null);
  assert.equal(comparePair(100,45,15),4);
  assert.equal(comparePair(100,25,30),null);
  assert.equal(comparePair(null,45,15),null);
});
test('rotated order covers each arm in every position',()=>{
  assert.deepEqual([0,1,2].map(i=>order(i)[0]),['0','A','B']);
});
test('pilot index is short and hides revoked material; detail carries evidence',async()=>{
  const s=pilot();
  try {
    const index=await s.index();
    assert.equal(index.length,6);
    assert(!index.some(x=>x.key==='isolation.fallback'||'value' in x));
    const latest=index.find(x=>x.key==='checkpoints.recovery');
    assert.deepEqual((await s.get(latest.entry_id)).evidence_refs,[{session_id:'fedora-fix',entry_id:'checkpoint'}]);
    assert.equal(await s.get('forged'),null);
    assert(search(s.records,'workaround fallback').some(x=>x.entry_id==='withdrawn'));
  } finally {s.close();}
});

test('formal driver wiring uses the same model and records all arm × repeat results',async()=>{
  const { createServer }=await import('node:http');
  const { mkdtempSync, readFileSync, writeFileSync, rmSync }=await import('node:fs');
  const { tmpdir }=await import('node:os');
  const { join }=await import('node:path');
  const { execFile }=await import('node:child_process');
  const { promisify }=await import('node:util');
  const { fileURLToPath }=await import('node:url');
  const parent=mkdtempSync(join(tmpdir(),'duya-c2-wiring-'));
  const records=['1','2','3'].map(entry_id=>({session_id:'s'+entry_id,entry_id,text:'bounded export',observed_at:'2026-01-01'}));
  const trace=join(parent,'bridge-calls.jsonl');
  const suite={project_id:'fixture',project_files:['package.json'],tasks:['convention','pitfall','status','revoked','convention','control'].map((kind,i)=>({
    id:'t'+i,kind,ask:'Return value true.',expected:{value:true},repeat:i===0?3:1,
    supporting_refs:kind==='control'?[]:[{session_id:'s1',entry_id:'1'}]
  }))};
  writeFileSync(join(parent,'suite.json'),JSON.stringify(suite));
  writeFileSync(join(parent,'bridge.mjs'),`
    import {appendFileSync} from 'node:fs';
    const log=x=>appendFileSync(${JSON.stringify(trace)},JSON.stringify(x)+'\\n');
    export async function open({project_id}) {return {
      kind:'c1-approved',project_id,version_id:1,manifest_digest:'a'.repeat(64),
      records:${JSON.stringify(records)}, session_ids:['s1','s2','s3'],approval_receipt:{version_id:1},
      offline:{total:12,human_review_seconds:1,extract_ms:1},
      index:async()=>{log('index');return [{entry_id:'memory-1',key:'sample',category:'pitfall',title:'Sample',version_id:1}];},
      wiki:async(query)=>{log("wiki:"+query);return {version_id:1,pages:[{topic:"demo"}]};},
      page:async(topic)=>{log("page:"+topic);return {version_id:1,notes:[{evidence_refs:[{session_id:"s1",entry_id:"1"}]}]};},
      get:async(id)=>{log(id);return {entry_id:id,value:'approved',version_id:1,evidence_refs:[{session_id:'s1',entry_id:'1'}]};},
      close:async()=>log('close')
    };}
  `);
  const requests=[];
  const server=createServer(async(req,res)=>{
    let buf='';
    for await (const c of req) buf+=c;
    const r=JSON.parse(buf);
    requests.push(r);
    const first=r.messages.length===2;
    const tags=r.messages[0].content;
    const hybrid=tags.includes('wiki:');
    const action=hybrid&&r.messages.length===2?{action:'wiki',query:'export'}:
      hybrid&&r.messages.length===4?{action:'page',topic:'demo'}:
      hybrid&&r.messages.length===6?{action:'search',query:'export'}:
      first&&tags.includes('get:')?{action:'get',entry_id:'memory-1'}:
      first&&tags.includes('search:')?{action:'search',query:'export'}:{action:'finish',answer:{value:true}};
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({model:r.model,choices:[{message:{content:JSON.stringify(action)},finish_reason:'stop'}],
      usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12,prompt_tokens_details:{cached_tokens:0}}}));
  });
  try {
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const path=fileURLToPath(new URL('./run.mjs',import.meta.url));
    const out=join(parent,'result');
    await promisify(execFile)(process.execPath,[path,'--bridge',join(parent,'bridge.mjs'),'--suite',join(parent,'suite.json'),
      '--endpoint',`http://127.0.0.1:${server.address().port}/v1/chat/completions`,'--model','fake','--hybrid','--out',out]);
    const result=JSON.parse(readFileSync(join(out,'runs.json'),'utf8'));
    assert.equal(result.rows.length,32);
    assert(result.rows.every(r=>r.correct&&r.error===null));
    assert(result.rows.filter(r=>r.arm==='B').every(r=>r.index_items===1&&r.history_calls===1));
    assert(result.rows.filter(r=>r.arm==='0').every(r=>r.actions.length===0));
    assert.equal(requests.length,72);
    assert(result.rows.filter(r=>r.arm==='C').every(r=>r.actions.map(a=>a.action).join(',')==='wiki,page,search'));
    assert(result.rows.filter(r=>r.arm==='C'&&r.task!=='t5').every(r=>r.history_support_retrieved));
    assert(requests.every(r=>r.temperature===0&&r.max_tokens===320&&r.model==='fake'));
    const calls=readFileSync(trace,'utf8').trim().split('\n').map(s=>JSON.parse(s));
    assert.equal(calls.filter(c=>c==='index').length,8);
    assert.equal(calls.filter(c=>c==='memory-1').length,8);
    assert.equal(calls.filter(c=>c==='wiki:export').length,8);
    assert.equal(calls.filter(c=>c==='page:demo').length,8);
    assert.equal(calls.at(-1),'close');
    assert.match(readFileSync(join(out,'report.md'),'utf8'),/正式对照/);
  } finally {
    server.close(); rmSync(parent,{recursive:true,force:true});
  }
});
