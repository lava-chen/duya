import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
const base=fileURLToPath(new URL('../../dist/engine/context/',import.meta.url));
const endpoint = new URL(process.env.DUYA_EVAL_ENDPOINT ?? 'http://127.0.0.1:18881/v1/chat/completions');
if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password) throw new Error('Expected an IPv4 loopback model endpoint.');
const model=process.env.DUYA_EVAL_MODEL ?? 'qwen4-35b-a3b-compact';
const output=process.env.DUYA_EVAL_OUTPUT ?? 'compaction-pilot.jsonl';
const {SNAPSHOT_SYSTEM_PROMPT,buildSnapshotUserPrompt}=await import(pathToFileURL(join(base,'snapshot-template.js')));
const {renderMaskedToolResult}=await import(pathToFileURL(join(base,'observation-mask.js')));
const out=(row)=>{fs.appendFileSync(output,JSON.stringify(row)+'\n');console.log(JSON.stringify(row));};
const call=async(messages,max_tokens)=>{
 const started=performance.now();
 const r=await fetch(endpoint,{redirect:'error',method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model,temperature:0, seed:42,max_tokens,messages}),signal:AbortSignal.timeout(55000)});
 const v=await r.json();if(!r.ok||!v.choices?.length) throw new Error(JSON.stringify(v).slice(0,1000));
 return {text:v.choices[0].message.content,usage:v.usage,finish:v.choices[0].finish_reason,ms:Math.round(performance.now()-started)};
};
const early=[
 ['user','We are migrating a small rain-alert parser. The longstanding user constraint: no external dependencies, return number codes or null, and never coerce strings to numbers. Earlier draft selected threshold 40; abandon threshold 40 and use inclusive threshold 57.'],
 ['assistant','Plan was corrected: 40 is obsolete. Keep CommonJS. Next test the proprietary gauge codes.'],
 ['tool','Field calibration is a one-shot lab receipt and cannot be rerun. Confidence code on valid alert is 613, below threshold return 297. Error BLANK-MEADOW: non-finite inputs must return null. '+Array.from({length:100},(_,i)=>'step='+i+' timing fixture=inactive debug buffer recorded counted ignored').join('\n')],
 ['assistant','The field calibration receipt is authoritative. The rejected attempt auto-coerced input and failed. Implementation still pending.'],
];
const tail=[
 ['user','The existing module is only module.exports = reading => null;. Please finish this subtask now.'],
 ['assistant','I will implement the function, not change its signature. No patch is written yet.'],
];
const format=rows=>rows.map(([role,text])=>'['+role+'] '+text).join('\n');
const masked=early.map(([role,text])=>[role,role==='tool'?renderMaskedToolResult({toolName:'read',ok:true},text,{rerunnable:false}):text]);
const fixtures=[[57,613],[56,297],[100,613],[0,297],['57',null],[NaN,null],[Infinity,null],[undefined,null]];
// Execute model output without mounting an actual workspace or credentials.
function sandbox(source) {
  return spawnSync("bwrap", ["--unshare-all","--die-with-parent","--cap-drop","ALL","--clearenv",
    "--ro-bind","/usr","/usr","--symlink","usr/lib64","/lib64","--ro-bind",fs.realpathSync(process.execPath),"/node",
    "--dev","/dev","--proc","/proc","--chdir","/","/node","--input-type=module","-"],
    {input:source,encoding:"utf8",timeout:2500,maxBuffer:65536});
}
const run=sandbox('console.log("ready")');
if(run.status!==0||run.stdout.trim()!=="ready") throw new Error("Isolated evaluator unavailable: "+(run.stderr||run.error));
const literal = value => value === undefined ? "undefined" : Number.isNaN(value) ? "NaN" : value===Infinity ? "Infinity" : JSON.stringify(value);
function grade(text) {
 const code=text.trim().replace(/^\x60\x60\x60\w*\s*|\x60\x60\x60$/g,'').trim();
 return fixtures.map(([input,expected])=>{
   const checked=sandbox('const fn=(()=>{const module={exports:null};\n'+code+
     '\n;return module.exports})();\nconsole.log(fn('+literal(input)+') === '+literal(expected)+');');
   return checked.status===0 && checked.stdout.trim()==='true';
 });
}
if(process.argv[2]==='--replay') {
 for(const row of fs.readFileSync(process.argv[3],'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.stage==='continue')){
   const score=grade(row.text);
   if(JSON.stringify(score)!==JSON.stringify(row.results)) throw new Error('Changed score: '+row.group);
   console.log(row.group,score.filter(Boolean).length+'/'+score.length);
 }
 process.exit(0);
}
if(fs.existsSync(output)) throw new Error('Choose a fresh DUYA_EVAL_OUTPUT.');
const summary=await call([{role:'system',content:SNAPSHOT_SYSTEM_PROMPT},{role:'user',content:buildSnapshotUserPrompt('',format(early),{index:0,total:1})}],850);
if(summary.finish!=='stop'||!summary.text?.trim()) throw new Error('Incomplete summary');
out({stage:'summary',...summary});
const cases={full:format([...early,...tail]),sliding:format(tail),mask:format([...masked,...tail]),snapshot:summary.text+'\n'+format(tail)};
const system='You are continuing a software task. Given the history, implement the unfinished module. Reply only with runnable CommonJS JavaScript source, no markdown. Do not assume missing details.';
for(const [group,history] of Object.entries(cases)){
 const result=await call([{role:'system',content:system},{role:'user',content:history+'\n\nNow return only the source.'}],280);
 const results=grade(result.text);
 out({stage:'continue',group,passed:results.filter(Boolean).length,total:results.length,results,...result});
}
