// Single-request prefill probe. Deliberately not a task-success benchmark.
import {appendFileSync, existsSync} from 'node:fs';
import {randomBytes, createHash} from 'node:crypto';
const endpoint=new URL(process.env.DUYA_EVAL_ENDPOINT ?? 'http://127.0.0.1:18881/v1/chat/completions');
if(endpoint.protocol!=='http:'||endpoint.hostname!=='127.0.0.1'||endpoint.username||endpoint.password)throw Error('Loopback HTTP required');
const output=process.env.DUYA_EVAL_OUTPUT ?? 'compaction-cache.jsonl';
if(existsSync(output))throw Error('Choose a fresh output file.');
const sizes=(process.env.DUYA_CACHE_PROBE_SIZES ?? '8192,32768').split(',').map(Number);
if(!sizes.length||sizes.some(n=>!Number.isSafeInteger(n)||n<1024||n>131072))throw Error('Invalid prompt targets');
const prime=process.env.DUYA_CACHE_PRIME==='1';
const model=process.env.DUYA_EVAL_MODEL ?? 'qwen4-35b-a3b-compact';
const terms='worker path shard complete waiting result index queue timing storage plugin test log retry verified opened parse rebuilt trace commit branch receipt runner idle'.split(' ');
const noise=n=>Array.from({length:n},(_,i)=>terms[(i*13+Math.floor(i/23)*3)%terms.length]).join(' ');
const out=row=>{appendFileSync(output,JSON.stringify(row)+'\n');console.log(JSON.stringify(row));};
const payload=(nonce,n)=>({model,temperature:0,seed:42,max_tokens:16,stream:true,stream_options:{include_usage:true},messages:[
 {role:'system',content:nonce+'\nYou are checking an archived build log. Follow the current user question only.'},
 {role:'user',content:'Unrelated archived build log:\n'+noise(n)+'\nCurrent question: reply with exactly CACHE-PROBE.'}
]});
async function run(body) {
 const request=JSON.stringify(body), started=performance.now();
 const result=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:request,redirect:'error',signal:AbortSignal.timeout(135000)});
 if(!result.ok||!result.body)throw Error('Model HTTP '+result.status+': '+await result.text());
 let buffer='', usage, timings, ttftMs, finish, text='';
 function handle(line) {
  if(!line.startsWith('data: '))return;
  const raw=line.slice(6).trim();if(raw==='[DONE]')return;
  const event=JSON.parse(raw);
  if(event.error)throw Error(JSON.stringify(event.error));
  if(event.usage)usage=event.usage;
  if(event.timings)timings=event.timings;
  const choice=event.choices?.[0];
  if(choice?.finish_reason)finish=choice.finish_reason;
  if(choice?.delta?.content){ttftMs??=Math.round(performance.now()-started);text+=choice.delta.content;}
 }
 for await(const chunk of result.body.pipeThrough(new TextDecoderStream())){
  buffer+=chunk; let i;
  while((i=buffer.indexOf('\n'))>=0){handle(buffer.slice(0,i));buffer=buffer.slice(i+1);}
 }
 if(buffer.trim())handle(buffer);
 if(!Number.isFinite(usage?.prompt_tokens)||!Number.isFinite(usage?.prompt_tokens_details?.cached_tokens)||!finish||ttftMs==null)
  throw Error('Invalid or missing cache/usage/stream telemetry');
 return {digest:createHash('sha256').update(request).digest('hex'),usage,timings:timings??null,
   ttftMs,apiMs:Math.round(performance.now()-started),finish,text};
}
const small=await run(payload(randomBytes(16).toString('hex'),128));
const large=await run(payload(randomBytes(16).toString('hex'),1024));
const slope=(large.usage.prompt_tokens-small.usage.prompt_tokens)/896;
const offset=large.usage.prompt_tokens-slope*1024;
if(slope<0.5||slope>4)throw Error('Unexpected calibration: '+slope);
out({stage:'calibration',model,slope,offset});
for(const target of sizes){
 const nonce=randomBytes(16).toString('hex');
 const words=Math.round((target-offset)/slope);
 const request=payload(nonce,words);
 const cold=await run(request);out({stage:'cold',target,...cold});
 if(prime)out({stage:'prime',target,...await run(payload(nonce,words-96))});
 const warm=await run(request);out({stage:'warm',target,...warm});
 const coldRatio=cold.usage.prompt_tokens_details.cached_tokens/cold.usage.prompt_tokens;
 const warmRatio=warm.usage.prompt_tokens_details.cached_tokens/warm.usage.prompt_tokens;
 const valid=cold.digest===warm.digest&&cold.usage.prompt_tokens===warm.usage.prompt_tokens&&
  Math.abs(cold.usage.prompt_tokens-target)<=target*.03&&coldRatio<=.01&&warmRatio>=.90&&cold.text===warm.text&&cold.finish==='stop'&&warm.finish==='stop';
 out({stage:'comparison',target,valid,coldRatio,warmRatio,ttftSavedMs:cold.ttftMs-warm.ttftMs});
 if(!valid)process.exitCode=2;
}
