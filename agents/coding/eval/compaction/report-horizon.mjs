// Recompute crossovers from raw provider usage. Weights are a sensitivity model,
// not a price or a claim that reported cache tokens are billed at these rates.
import {readFileSync} from 'node:fs';
const [path, cachedWeight='1', outputWeight='1']=process.argv.slice(2);
const cw=Number(cachedWeight), ow=Number(outputWeight);
if(!path || !Number.isFinite(cw) || !Number.isFinite(ow) || cw<0 || ow<0)
 throw Error('Usage: node report-horizon.mjs TRACE.jsonl [cached_weight=1] [output_weight=1]');
const rows=readFileSync(path,'utf8').trim().split('\n').map(JSON.parse);
const rounds=[];
const sums={full:{cost:0,apiMs:0,passed:0},snapshot:{cost:0,apiMs:0,passed:0}};
let summary=false, n=1, seen=new Set();
for(const r of rows) {
 if(r.stage==='comparison'){
  if(!summary||seen.size!==2||r.turn!==n)throw Error('Incomplete/unpaired trace');
  const {full,snapshot}=sums;
  rounds.push({turn:n,full:full.cost,snapshot:snapshot.cost,saved:full.cost-snapshot.cost,
    fullApiMs:full.apiMs,snapshotApiMs:snapshot.apiMs,fullPassed:full.passed,snapshotPassed:snapshot.passed});
  n++;seen=new Set();continue;
 }
 if(r.stage==='summary'){
  if(summary||r.finish!=='stop')throw Error('Incomplete or repeated summary');
  summary=true;
 }else{
  if(r.stage!=='continue'||r.turn!==n||!Object.hasOwn(sums,r.group)||seen.has(r.group))throw Error('Unpaired trace');
  seen.add(r.group);
 }
 const target=sums[r.group??'snapshot'];
 const i=r.usage?.prompt_tokens,o=r.usage?.completion_tokens,c=r.usage?.prompt_tokens_details?.cached_tokens;
 if(![i,o,r.ms].every(v=>Number.isFinite(v)&&v>=0))throw Error('Unknown usage/latency');
 if(cw!==1&&(!Number.isFinite(c)||c<0||c>i))throw Error('Cache reporting missing/invalid; cannot apply weights');
 target.cost+=cw===1?i+o*ow:i-c+c*cw+o*ow;
 target.apiMs+=r.ms;target.passed+=Number(r.correct===true);
}
if(!rounds.length||seen.size)throw Error('Missing completed pairs');
const first=rounds.find(r=>r.saved>0)?.turn??null;
const lastLoss=rounds.findLastIndex(r=>r.saved<=0);
console.log(JSON.stringify({weights:{uncachedInput:1,cachedInput:cw,output:ow},first,sustained:rounds[lastLoss+1]?.turn??null,rounds},null,2));
