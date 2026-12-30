// Disposable signed native scoped owner -> actual LPAC SDK -> controlled
// incomplete HTTP SSE -> loss of owner -> explicit same-session resume.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,copyFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {connectOwnedStdioPreflight} from '../index.mjs';
assert.equal(process.platform,'win32');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.GITHUB_ACTIONS,'true');
function bounded(promise,label,ms=40000){let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]).finally(()=>clearTimeout(timer));}
let requests=0,serverError,startedSignal,closedSignal;
const started=new Promise(resolve=>{startedSignal=resolve});const closed=new Promise(resolve=>{closedSignal=resolve});
const server=createServer((req,res)=>{
 let body='';req.setEncoding('utf8');req.on('data',chunk=>{body+=chunk;});
 req.on('end',()=>{
  requests++;
  try{
   assert.equal(requests,1,'unconfirmed external effect must not be duplicated');assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');
   assert.equal(req.headers.authorization,'Bearer fixture-token');const payload=JSON.parse(body);assert.equal(payload.model,'fixture-active-loss');assert.equal(payload.stream,true);
   res.on('close',closedSignal);res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive'});
   res.write(`data: ${JSON.stringify({choices:[{index:0,delta:{content:'incomplete'},finish_reason:null}]})}\n\n`);startedSignal();
   // Deliberately never send a terminal frame. Actual provider result is
   // unknown; remote request receipt is observable, completion is not.
  }catch(error){serverError=error;res.writeHead(500);res.end();}
 });
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const root=await mkdtemp(join(process.env.LOCALAPPDATA,'duya-active-model-loss-'));
const state=join(root,'state'),source=join(root,'artifact');const exe=join(process.env.DUYA_TEST_SIGNED_PROVIDER_PACKAGE,'resources','bin','duya-kerneld.exe');
let child,client;
async function open(){
 child=spawn(exe,['windows-scoped-owner-fixture','--data-dir',state],{env:{...process.env,DUYA_TEST_OWNER_SIGNED_PIN:process.env.DUYA_TEST_PUBLISHER_PIN},stdio:['pipe','pipe','pipe'],windowsHide:true});
 child.stderr.on('data',chunk=>process.stderr.write(String(chunk).slice(0,4000)));client=await connectOwnedStdioPreflight(child);
 assert.deepEqual((await client.health()).capabilities,['windows.scoped-harness.v1']);
}
async function close(){const finished=child.exitCode!==null?Promise.resolve([child.exitCode]):once(child,'exit');client.close();assert.equal((await bounded(finished,'active owner exit not confirmed',30000))[0],0);child=undefined;client=undefined;}
try{
 await mkdir(source);await copyFile(process.env.DUYA_TEST_SCOPED_ACTIVE_MODEL_BUNDLE,join(source,'model.mjs'));
 await writeFile(join(source,'duya-plugin.json'),JSON.stringify({schemaVersion:1,id:'example.active-model-loss',version:'1.0.0',name:'Active Loss',agent:{name:'Active Loss',harnessName:'active-model-loss',version:'1.0.0',trustTier:'in-process-trusted',entrypoint:{program:'node',args:['./model.mjs']},protocol:{id:'fixture.active-loss/v1'},requires:{models:['default']}}}));
 await open();const reviewed=await client.call('windows.harness.inspect',{directory:source});
 const approval=(await client.call('windows.harness.install',{token:reviewed.token,integrity:reviewed.preview.integrity})).installed;
 const url=`http://127.0.0.1:${server.address().port}/v1`;
 await client.call('windows.models.configure',{protocol:'openai',base_url:url,model:'fixture-active-loss',api_key:'fixture-token'});
 const target={id:approval.id,integrity:approval.integrity,model_resource:'/models/default',actor_id:null};
 const sessionReview=await client.call('windows.session.review',target);
 const actor_id=(await client.call('windows.session.create',{token:sessionReview.token,request_id:randomUUID()})).actor_id;
 await client.call('channels.send',{actor_id,priority:'normal',idempotency_key:'active-loss-message',payload:{question:'active loss'}});
 await bounded(started,'controlled model request not observed',60000);assert.equal(requests,1);
 await close();await bounded(closed,'active provider connection not closed',30000);
 await open();const interrupted=(await client.call('actors.get',{actor_id})).actor;
 assert.equal(interrupted.status,'PARKED');assert.equal(interrupted.latest_cp_seq,0);
 await new Promise(resolve=>setTimeout(resolve,1500));assert.equal(requests,1,'reopen must not automatically replay unknown model effect');
 let signal;const receipt=new Promise(resolve=>{signal=resolve});const events=[];
 const watch=await client.journal.watch({actor_id,from_seq:0},{onEvent:event=>{events.push(event);if(event.event_type==='fixture.active_loss_unknown')signal(event);}});
 const resumeReview=await client.call('windows.session.review',{...target,actor_id});await client.call('windows.session.resume',{token:resumeReview.token});
 assert.deepEqual((await bounded(receipt,'unknown effect denial not observed after explicit resume',60000)).payload,{status:'UNKNOWN',duplicate:false});
 assert.equal(requests,1);assert.equal(events.filter(event=>event.event_type==='EFFECT_INTENT').length,1);
 assert.ok(events.some(event=>event.event_type==='EFFECT_UNKNOWN'));assert.ok(!events.some(event=>event.event_type==='EFFECT_SETTLED'));
 await watch.unwatch();assert.equal((await client.call('actors.get',{actor_id})).actor.status,'TERMINATED');
 await close();if(serverError)throw serverError;
 console.log('PASS: actual outstanding controlled model stream closed on owner loss; explicit same-Actor/same-key resume denied UNKNOWN without second external request. No live provider or exactly-once remote execution claim.');
}finally{client?.close();if(child?.exitCode===null)child.kill();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true,maxRetries:30,retryDelay:100});}
