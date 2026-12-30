// Disposable publisher-signed native owner integration. Actual independently
// bundled Harness SDK, simulated user confirmation, no public release or
// live provider. The native daemon consumes review token; never a raw grant.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,mkdir,copyFile,writeFile,readFile,appendFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {connectOwnedStdioPreflight} from "../index.mjs";
assert.equal(process.platform,"win32");
assert.equal(process.env.RUNNER_ENVIRONMENT,"github-hosted");
assert.equal(process.env.GITHUB_ACTIONS,"true");
const executable=join(process.env.DUYA_TEST_SIGNED_PROVIDER_PACKAGE,"resources","bin","duya-kerneld.exe");
const bundle=process.env.DUYA_TEST_SCOPED_OWNER_BUNDLE;
const root=await mkdtemp(join(process.env.LOCALAPPDATA,"duya-scoped-native-"));
const source=join(root,"independent-artifact");const state=join(root,"native-state");
let client,child;
const denied=err=>err.code==="CAPABILITY_DENIED"||err.code==="INVALID_ARGUMENT";
async function open(){
  child=spawn(executable,["windows-scoped-owner-fixture","--data-dir",state],{env:{...process.env,DUYA_TEST_OWNER_SIGNED_PIN:process.env.DUYA_TEST_PUBLISHER_PIN},stdio:["pipe","pipe","pipe"],windowsHide:true});
  child.stderr.on("data",chunk=>process.stderr.write(String(chunk).slice(0,4000)));
  client=await connectOwnedStdioPreflight(child);
  const health=await client.health();
  assert.deepEqual(health.capabilities,["windows.scoped-harness.v1"]);
  assert.equal(health.sandbox_backend,"lpac-registryRead");
}
async function close(){
  if(!child)return;
  const exited=child.exitCode!==null?Promise.resolve([child.exitCode,child.signalCode]):once(child,"exit");
  client?.close();
  const [code]=await Promise.race([exited,new Promise((_,reject)=>setTimeout(()=>reject(new Error("scoped owner exit not confirmed")),10000))]);
  assert.equal(code,0);
  child=undefined;client=undefined;
}
const review=()=>client.call("windows.harness.inspect",{directory:source});
async function install(item){return client.call("windows.harness.install",{token:item.token,integrity:item.preview.integrity});}
async function list(){return (await client.call("windows.harness.list",{})).harnesses;}
try{
  await mkdir(source);
  await copyFile(bundle,join(source,"echo.mjs"));
  await writeFile(join(source,"duya-plugin.json"),JSON.stringify({schemaVersion:1,id:"example.echo",version:"1.0.0",name:"Echo",agent:{name:"Echo",harnessName:"example-echo",version:"1.0.0",trustTier:"in-process-trusted",entrypoint:{program:"node",args:["./echo.mjs"]},protocol:{id:"example.echo/v1"}}}));
  await open();
  await assert.rejects(client.call("harnesses.register",{name:"arbitrary",spec:{type:"command",program:"cmd.exe"}}),denied);
  await assert.rejects(client.call("actors.spawn",{}),denied);
  await assert.rejects(client.call("resources.register_provider",{}),denied);
  await assert.rejects(client.call("actors.get",{actor_id:"not-owned"}),denied);
  const cancelled=await review();
  assert.equal((await client.call("windows.harness.cancel",{token:cancelled.token})).cancelled,true);
  await assert.rejects(install(cancelled),denied);
  assert.deepEqual(await list(),[]);
  const stale=await review();
  await appendFile(join(source,"echo.mjs"),"\n// changed after approval\n");
  await assert.rejects(install(stale),denied);
  await copyFile(bundle,join(source,"echo.mjs"));
  const accepted=await review();
  const approval=(await install(accepted)).installed;
  assert.equal(approval.id,"example.echo");
  assert.equal(approval.integrity,accepted.preview.integrity);
  assert.equal((await list())[0].enabled,true);
  await assert.rejects(install(await review()),denied);
  await assert.rejects(client.call("windows.session.create",{id:approval.id,integrity:approval.integrity,model_resource:"/models/forbidden",request_id:randomUUID()}),denied);
  await assert.rejects(client.call("windows.session.create",{id:approval.id,integrity:approval.integrity,model_resource:null,request_id:randomUUID(),grants:[{}]}),denied);
  const target={id:approval.id,integrity:approval.integrity,model_resource:null,actor_id:null};
  await assert.rejects(client.call("windows.session.review",{...target,model_resource:"/models/forbidden"}),denied);
  const cancelledSession=await client.call("windows.session.review",target);
  await client.call("windows.session.cancel",{token:cancelledSession.token});
  await assert.rejects(client.call("windows.session.create",{token:cancelledSession.token,request_id:randomUUID()}),denied);
  const acceptedSession=await client.call("windows.session.review",target);
  const request={token:acceptedSession.token,request_id:randomUUID()};
  const session=await client.call("windows.session.create",request);
  const actor_id=session.actor_id;
  await assert.rejects(client.call("windows.session.create",request),denied);
  let resolveEvent;const event=new Promise(resolve=>{resolveEvent=resolve});
  const watch=await client.journal.watch({actor_id,from_seq:0},{onEvent:item=>{if(item.event_type==="fixture.echo")resolveEvent(item);}});
  await client.call("channels.send",{actor_id,priority:"normal",idempotency_key:"scoped-start",payload:{question:"fixture request"}});
  const receipt=await Promise.race([event,new Promise((_,reject)=>setTimeout(()=>reject(new Error("scoped native actor receipt timeout")),30000))]);
  assert.deepEqual(receipt.payload,{answer:"echo: fixture request"});
  await watch.unwatch();
  const status=await client.call("actors.get",{actor_id});
  assert.equal(status.actor.status,"TERMINATED");assert.equal(status.actor.latest_cp_seq,1);
  await close();
  await open();
  assert.equal((await list())[0].preview.integrity,approval.integrity);
  assert.equal((await client.call("actors.get",{actor_id})).actor.latest_cp_seq,1);
  assert.equal((await client.call("actors.list",{})).actors.some(actor=>actor.actor_id===actor_id),true);
  await assert.rejects(client.call("windows.session.review",{...target,actor_id}),denied);
  const disabled=await client.call("windows.harness.disable",{id:approval.id});
  assert.equal(disabled.disabled,true);assert.equal(disabled.processes_stopped,true);
  await assert.rejects(client.call("windows.session.review",target),denied);
  await close();
  await open();
  assert.equal((await list())[0].enabled,false);
  assert.equal((await client.call("actors.get",{actor_id})).actor.latest_cp_seq,1);
  await assert.rejects(client.call("windows.session.review",target),denied);
  // Exact model resource and credential/endpoint snapshot are tied to
  // one owner-generation confirmation token. Changing a private profile
  // after Main review cannot silently authorize a different route.
  const modelSource=join(root,"model-artifact");await mkdir(modelSource);
  await copyFile(bundle,join(modelSource,"echo.mjs"));
  await writeFile(join(modelSource,"duya-plugin.json"),JSON.stringify({schemaVersion:1,id:"example.model-review",version:"1.0.0",name:"Model Review",agent:{name:"Model Review",harnessName:"example-model-review",version:"1.0.0",trustTier:"in-process-trusted",entrypoint:{program:"node",args:["./echo.mjs"]},protocol:{id:"example.echo/v1"},requires:{models:["default"]}}}));
  const m=(await install(await client.call("windows.harness.inspect",{directory:modelSource}))).installed;
  await client.call("windows.models.configure",{protocol:"openai",base_url:"http://127.0.0.1:9/v1",model:"fixture-model-before",api_key:"fixture-only"});
  const modelTarget={id:m.id,integrity:m.integrity,model_resource:"/models/default",actor_id:null};
  await assert.rejects(client.call("windows.session.review",{...modelTarget,model_resource:"/models/*"}),denied);
  const mreview=await client.call("windows.session.review",modelTarget);
  assert.deepEqual(mreview.model,{resource:"/models/default",model:"fixture-model-before",protocol:"openai",endpoint:"http://127.0.0.1:9/v1"});
  const cfg=join(state,"models.json"),original=await readFile(cfg);const changed=JSON.parse(original);
  changed.profiles[0].upstreamModel="fixture-model-after";await writeFile(cfg,JSON.stringify(changed));
  await assert.rejects(client.call("windows.session.create",{token:mreview.token,request_id:randomUUID()}),denied);
  await writeFile(cfg,original);
  assert.equal((await client.call("actors.list",{})).actors.length,1);
  const newReview=await client.call("windows.session.review",modelTarget);
  assert.equal(newReview.model.model,"fixture-model-before");await client.call("windows.session.cancel",{token:newReview.token});
  await close();
  console.log("PASS: actual fixture-signed installed native owner → review/cancel/mutation checks → durable approved artifact → LPAC SDK → journal → restart and disabled receipt; unsupported authority denied.");
}finally{
  client?.close();if(child?.exitCode===null)child.kill();
  await rm(root,{recursive:true,force:true,maxRetries:30,retryDelay:100});
}
