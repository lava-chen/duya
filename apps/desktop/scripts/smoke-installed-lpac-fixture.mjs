// Disposable installed Electron fixture only. This does not advertise
// normal Coding/custom Harness product admission or live model use.
import assert from "node:assert/strict";
import { mkdtemp,rm } from "node:fs/promises";
import path from "node:path";
import { _electron } from "@playwright/test";
import { finishReleaseSmoke } from "./release-smoke-teardown.mjs";
assert.equal(process.platform,"win32");
assert.equal(process.env.RUNNER_ENVIRONMENT,"github-hosted");
assert.equal(process.env.GITHUB_ACTIONS,"true");
assert.ok(process.env.DUYA_TEST_OWNER_SIGNED_PIN);
const root=await mkdtemp(path.join(process.env.LOCALAPPDATA,"duya-installed-lpac-electron-"));
let app, failure;
try {
  app=await _electron.launch({executablePath:path.resolve(process.argv[2]),args:[`--user-data-dir=${path.join(root,"profile")}`,"--lang=en-US"],env:{...process.env,DUYA_DATA_ROOT:path.join(root,"data")},timeout:30000});
  const window=await app.firstWindow();
  await window.waitForFunction(()=>typeof globalThis.duyaHost?.kernel?.installedLpacFixture==="function",null,{timeout:30000});
  const receipt=await window.evaluate(async()=>{
    const kernel=globalThis.duyaHost.kernel;
    const endpoint=await kernel.installedLpacFixture();
    if(endpoint.transport!=="owner-ipc")throw new Error("not native owner transport");
    const session=endpoint.ownerSession;
    let serial=0;
    const call=(op,payload)=>kernel.ownerExchange(session,{frame:"call",id:`installed-${++serial}`,epoch:null,op,payload});
    const health=await call("kernel.health",{});
    const denied=await call("actors.get",{actor_id:"not-the-owned-actor"});
    if(!health.ok||denied.ok||denied.error?.code!=="CAPABILITY_DENIED")throw new Error("owner authority mismatch");
    const actor_id="windows-owner-fixture-echo";
    let resolveEvent;
    const event=new Promise(resolve=>{resolveEvent=resolve;});
    const unlisten=kernel.ownerPush(session,frame=>{if(frame.kind==="journal_event"&&frame.event?.event_type==="fixture.echo")resolveEvent(frame.event);});
    const watch=await call("journal.watch",{actor_id,from_seq:0});
    if(!watch.ok)throw new Error("watch not admitted");
    const start=await call("channels.send",{actor_id,priority:"normal",idempotency_key:"fixture-start",payload:{question:"fixture request"}});
    if(!start.ok)throw new Error("message not admitted");
    const output=await Promise.race([event,new Promise(resolve=>setTimeout(()=>resolve(null),30000))]);
    if(!output){
      const status=await call("actors.get",{actor_id});
      const actor=status.result?.actor;
      throw new Error(`actor journal timeout: ${JSON.stringify({status:actor?.status,epoch:actor?.lease_epoch,checkpoint:actor?.latest_cp_seq,journal:actor?.last_journal_seq})}`);
    }
    const unwatch=await call("journal.unwatch",{subscription_id:watch.result.subscription_id});
    if(!unwatch.ok)throw new Error("unwatch not admitted");
    unlisten();
    await kernel.ownerClose(session);
    let revoked=false;
    try{await call("kernel.health",{});}catch{revoked=true;}
    return {payload:output.payload,actor:output.actor_id,revoked};
  });
  assert.deepEqual(receipt,{payload:{answer:"echo: fixture request"},actor:"windows-owner-fixture-echo",revoked:true});
  console.log("PASS: installed Electron renderer → sandboxed preload → authenticated Main → actual installed broker → LPAC registryRead actor → real journal → renderer; scoped negative and revoked generation receipts passed.");
}catch(error){failure=error;}
try{await finishReleaseSmoke({app,removeProfile:()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200})});}
catch(error){if(failure)throw new AggregateError([failure,error]);throw error;}
if(failure)throw failure;
