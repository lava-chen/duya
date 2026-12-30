// Test-only deterministic disconnect barriers: before staging, after claim,
// and after the restricted process is created suspended but before resume.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,mkdir,copyFile,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {connectOwnedStdioPreflight} from '../index.mjs';
assert.equal(process.platform,'win32');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
const exe=join(process.env.DUYA_TEST_SIGNED_PROVIDER_PACKAGE,'resources','bin','duya-kerneld.exe');
for(const phase of ['prepare','claim','before_resume','disable_claim']){
 const root=await mkdtemp(join(process.env.LOCALAPPDATA,'duya-owner-loss-'));
 const state=join(root,'state'),source=join(root,'artifact'),marker=join(root,'phase');
 let child,client;
 async function open(pause){
  const env={...process.env,DUYA_TEST_OWNER_SIGNED_PIN:process.env.DUYA_TEST_PUBLISHER_PIN};
  if(pause){env.DUYA_TEST_SCOPED_PAUSE_PHASE=phase==='disable_claim'?'claim':phase;env.DUYA_TEST_SCOPED_PAUSE_MARKER=marker;}
  child=spawn(exe,['windows-scoped-owner-fixture','--data-dir',state],{env,stdio:['pipe','pipe','pipe'],windowsHide:true});
  child.stderr.on('data',chunk=>process.stderr.write(String(chunk).slice(0,4000)));
  client=await connectOwnedStdioPreflight(child);
  assert.deepEqual((await client.health()).capabilities,['windows.scoped-harness.v1']);
 }
 async function close(allowFailure=false){
  const exited=child.exitCode!==null?Promise.resolve([child.exitCode,child.signalCode]):once(child,'exit');
  client.close(); const [code]=await Promise.race([exited,delay(20000).then(()=>{throw Error('owner loss exit not confirmed '+phase);})]);
  if(!allowFailure)assert.equal(code,0);else assert.ok(code===0||code===1,`unexpected owner exit ${code}`);
  child=undefined;client=undefined;
 }
 async function waitMarker(){for(let i=0;i<300;i++){try{await readFile(marker);return;}catch{await delay(100);}}throw Error('phase marker missing '+phase);}
 try{
  await mkdir(source);await copyFile(process.env.DUYA_TEST_SCOPED_OWNER_BUNDLE,join(source,'echo.mjs'));
  await writeFile(join(source,'duya-plugin.json'),JSON.stringify({schemaVersion:1,id:'example.echo',version:'1.0.0',name:'Echo',agent:{name:'Echo',harnessName:'example-echo',version:'1.0.0',trustTier:'in-process-trusted',entrypoint:{program:'node',args:['./echo.mjs']},protocol:{id:'example.echo/v1'}}}));
  await open(true);
  const review=await client.call('windows.harness.inspect',{directory:source});
  const approval=(await client.call('windows.harness.install',{token:review.token,integrity:review.preview.integrity})).installed;
  const sessionReview=await client.call('windows.session.review',{id:approval.id,integrity:approval.integrity,model_resource:null,actor_id:null});
  const pending=client.call('windows.session.create',{token:sessionReview.token,request_id:randomUUID()});
  let actor;
  if(phase==='prepare'){void pending.catch(()=>{});}else{
   actor=(await pending).actor_id;
   await client.call('channels.send',{actor_id:actor,priority:'normal',idempotency_key:'no-replay',payload:{question:'must not run'}});
  }
  await waitMarker();
  if(phase==='disable_claim'){
   const disabled=await client.call('windows.harness.disable',{id:approval.id});
   assert.deepEqual(disabled,{disabled:true,processes_stopped:true});
   assert.equal((await client.call('actors.get',{actor_id:actor})).actor.latest_cp_seq,0);
   await assert.rejects(client.call('windows.session.review',{id:approval.id,integrity:approval.integrity,model_resource:null,actor_id:null}));
  }
  await close(phase==='prepare');await open(false);
  const actors=(await client.call('actors.list',{})).actors;
  if(phase==='prepare')assert.equal(actors.length,0);
  else{
   assert.equal(actors.length,1);assert.equal(actors[0].actor_id,actor);assert.equal(actors[0].latest_cp_seq,0);
   await delay(1000);assert.equal((await client.call('actors.get',{actor_id:actor})).actor.latest_cp_seq,0);
  }
  if(phase==='disable_claim')assert.equal((await client.call('windows.harness.list',{})).harnesses[0].enabled,false);
  await close();console.log('PASS owner-loss/disable boundary:',phase,'no admitted late checkpoint or automatic replay');
 }finally{client?.close();if(child?.exitCode===null)child.kill();await rm(root,{recursive:true,force:true,maxRetries:30,retryDelay:100});}
}
