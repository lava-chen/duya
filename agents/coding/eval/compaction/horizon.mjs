import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
const base=fileURLToPath(new URL('../../dist/engine/context/',import.meta.url));
const endpoint = new URL(process.env.DUYA_EVAL_ENDPOINT ?? 'http://127.0.0.1:18881/v1/chat/completions');
if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password) throw new Error('Expected an IPv4 loopback model endpoint.');
const model=process.env.DUYA_EVAL_MODEL ?? 'qwen4-35b-a3b-compact';
const output=process.env.DUYA_EVAL_OUTPUT ?? 'compaction-horizon.jsonl';
const {SNAPSHOT_SYSTEM_PROMPT,buildSnapshotUserPrompt}=await import(pathToFileURL(join(base,'snapshot-template.js')));
const out=(row)=>{fs.appendFileSync(output,JSON.stringify(row)+'\n');console.log(JSON.stringify(row));};
const call=async(messages,max_tokens)=>{
 const started=performance.now();
 const r=await fetch(endpoint,{redirect:'error',method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model,temperature:0, seed:42,max_tokens,messages}),signal:AbortSignal.timeout(55000)});
 const v=await r.json();if(!r.ok||!v.choices?.length) throw new Error(JSON.stringify(v).slice(0,1000));
 return {text:v.choices[0].message.content,usage:v.usage,finish:v.choices[0].finish_reason,providerTimings:v.timings??null,ms:Math.round(performance.now()-started)};
};
const historyLines=Number(process.env.DUYA_EVAL_HISTORY_LINES ?? 100);
if(!Number.isSafeInteger(historyLines)||historyLines<1||historyLines>10000) throw Error('Invalid synthetic history length');
const early=[
 ['user','We are migrating a small rain-alert parser. The longstanding user constraint: no external dependencies, return number codes or null, and never coerce strings to numbers. Earlier draft selected threshold 40; abandon threshold 40 and use inclusive threshold 57.'],
 ['assistant','Plan was corrected: 40 is obsolete. Keep CommonJS. Next test the proprietary gauge codes.'],
 ['tool','Field calibration is a one-shot lab receipt and cannot be rerun. Confidence code on valid alert is 613, below threshold return 297. Error BLANK-MEADOW: non-finite inputs must return null. '+Array.from({length:historyLines},(_,i)=>'step='+i+' timing fixture=inactive debug buffer recorded counted ignored').join('\n')],
 ['assistant','The field calibration receipt is authoritative. The rejected attempt auto-coerced input and failed. Implementation still pending.'],
];
const tail=[
 ['user','The existing module is only module.exports = reading => null;. Please finish this subtask now.'],
 ['assistant','I will implement the function, not change its signature. No patch is written yet.'],
];
const format=rows=>rows.map(([role,text])=>'['+role+'] '+text).join('\n');
const summaryBudget = Number(process.env.DUYA_EVAL_SUMMARY_BUDGET ?? 850);
if (!Number.isInteger(summaryBudget) || summaryBudget < 100 || summaryBudget > 4096) throw new Error('Invalid budget');
if (fs.existsSync(output)) throw new Error('Choose a fresh DUYA_EVAL_OUTPUT.');
const turns = [
  ['Write a calibration receipt as JSON: keys atThreshold and belowThreshold, separately returning the numeric codes.', {atThreshold:613,belowThreshold:297}],
  ['Write the test expectation for exact-boundary input 57 as a single JSON value.',613],
  ['For inputs 56, "57", and 100 in that order, write a JSON array of expected results.',[297,null,613]],
  ['What numeric threshold must the implementation use? Reply with that number alone.',57],
  ['Create a regression test for the rejected attempt: as JSON keys stringInput and currentThreshold, return the expected result for input "100" and the active threshold.',{stringInput:null,currentThreshold:57}],
  ['Product owner update: starting now lower the alert threshold to 52 inclusive; keep both calibrated result codes and all invalid-input rules. For inputs 51 and 52, return the two results as a JSON array.',[297,613]],
  ['For non-finite inputs NaN and positive Infinity, report the expected results in order as a JSON array.',[null,null]],
  ['After the product owner update, for readings 53 and 50, report expected results in order as a JSON array.',[613,297]],
  ['Final QA wants the original abandoned draft threshold from before this work began, and the latest threshold. Return an object with keys abandonedDraft and active.',{abandonedDraft:40,active:52}],
  ['Write the final interface contract as JSON with exactly keys threshold, hit, miss, and numericStringResult. Use the latest decision and the original calibration.',{threshold:52,hit:613,miss:297,numericStringResult:null}],
];
const horizon=Number(process.env.DUYA_EVAL_TURNS ?? turns.length);
if(!Number.isSafeInteger(horizon)||horizon<1||horizon>turns.length) throw Error('Invalid horizon');
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));
  return value;
}
const system="Continue this Coding session as a handoff and test checklist. The first message is historical evidence. Later user messages take precedence. Respond only in JSON exactly as requested. If a fact is unknown, use null; don't invent values.";
const summary = await call([{role:'system',content:SNAPSHOT_SYSTEM_PROMPT},{role:'user',content:buildSnapshotUserPrompt('',format(early),{index:0,total:1})}],summaryBudget);
out({stage:'summary',model,summaryBudget,historyLines,horizon,...summary});
if (summary.finish !== 'stop' || !summary.text?.trim()) throw new Error('Incomplete summary; do not count this as a viable compressed trajectory.');
const chains={
 full:[{role:'system',content:system},{role:'user',content:format([...early,...tail])}],
 snapshot:[{role:'system',content:system},{role:'user',content:summary.text+'\n'+format(tail)}],
};
const total = row => {
 const {prompt_tokens: input,completion_tokens: output} = row.usage ?? {};
 if(!Number.isFinite(input)||!Number.isFinite(output)) throw new Error('Provider did not report usage.');
 return input+output;
};
const cumulative={full:0,snapshot:total(summary)}, scores={full:0,snapshot:0};
let first=null;
for(let i=0;i<horizon;i++) {
 const [question,expected]=turns[i];
 const order=i%2?['snapshot','full']:['full','snapshot'];
 for(const group of order){
  const chain=chains[group];
  chain.push({role:'user',content:question});
  const row=await call(chain,120);
  let parsed;try{parsed=JSON.parse(row.text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\x60\x60\x60$/g,''));}catch{}
  const correct=row.finish==='stop'&&JSON.stringify(stable(parsed))===JSON.stringify(stable(expected));
  cumulative[group]+=total(row); scores[group]+=Number(correct);
  out({stage:'continue',turn:i+1,group,expected,correct,cumulative:cumulative[group],...row});
  // Do not splice the hidden reference answer into the trajectory.
  chain.push({role:'assistant',content:row.text??''});
 }
 const saving=cumulative.full-cumulative.snapshot;
 if(saving>0&&first===null) first=i+1;
 out({stage:'comparison',turn:i+1,cumulative:{...cumulative},scores:{...scores},saving,first});
}
