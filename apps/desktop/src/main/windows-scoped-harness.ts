// Trusted Main adapter for the minimal native Windows Harness profile.
import {dialog,type BrowserWindow} from "electron";
import {spawn,type ChildProcessWithoutNullStreams} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {lstatSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {once} from "node:events";
import {connectOwnedStdioPreflight,type KernelClient} from "@duya-ai/client-sdk";
import type {ActorRecord,JournalEvent,JsonValue} from "@duya-ai/protocol";
import type {WindowsScopedArtifact,WindowsScopedModel,WindowsScopedSnapshot} from "../shared/ipc-contract";
type Owner=Electron.WebFrameMain;
type SessionReview={token:string;artifact:WindowsScopedArtifact;model:(WindowsScopedModel & {endpoint:string})|null};
type Bound={owner:Owner;client:KernelClient;child:ChildProcessWithoutNullStreams;watch?:Awaited<ReturnType<KernelClient["journal"]["watch"]>>;watchActor?:string};
const identifier=(value:unknown):value is string=>typeof value==="string"&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
const label=(value:string)=>value.replace(/[\p{Cc}\p{Cf}]/gu," ").slice(0,240);
const deny=(message:string)=>new Error(message);
export function createWindowsScopedHarness(options:{current:()=>BrowserWindow|undefined;resources:string;state:string;fixture:boolean;emit:(actorId:string,event:JournalEvent)=>void}){
  let active:Bound|undefined,pending:{owner:Owner;child:ChildProcessWithoutNullStreams}|undefined;
  let operation=false, closing:Promise<void>|undefined, closeFailed=false;
  const live=(owner:Owner)=>{const win=options.current();return win&&!win.isDestroyed()&&win.webContents.mainFrame===owner?win:undefined;};
  // Native child: scheduler join <=8s + tracked Actor exit <=8s;
  // relay waits <=20s; Main allows 25s and blocks another generation.
  function close():Promise<void>{
    if(closing)return closing;
    const owned=active,starting=pending;active=undefined;pending=undefined;
    const child=owned?.child??starting?.child;if(!child)return Promise.resolve();
    const task=(async()=>{
      const exiting=child.exitCode!==null||child.signalCode!==null?Promise.resolve([child.exitCode,child.signalCode]):once(child,"exit");
      if(owned)owned.client.close();else child.kill();
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        const result=await Promise.race([exiting,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),25000);timer.unref();})]);
        if(!result){child.kill();throw deny("Native Windows owner exit was not confirmed; restart Desktop before reuse");}
        if(owned&&Array.isArray(result)&&result[0]!==0)throw deny("Native Windows owner exited without clean receipt; restart Desktop before reuse");
      }finally{if(timer)clearTimeout(timer);}
    })();closing=task;
    void task.then(()=>{if(closing===task)closing=undefined;},()=>{closeFailed=true;if(closing===task)closing=undefined;});
    return task;
  }
  function ownerChanged(owner:Owner){if(active?.owner===owner||pending?.owner===owner)void close().catch(()=>{});}
  function verifiedImage(){
    const executable=join(options.resources,"bin","duya-kerneld.exe");
    const receiptFile=join(options.resources,"bin","kernel-candidate.json");
    const receiptStat=lstatSync(receiptFile),stat=lstatSync(executable);
    if(!receiptStat.isFile()||receiptStat.size>16384||!stat.isFile()||stat.size<=0||stat.size>160*1024*1024)throw deny("Invalid installed Windows Kernel payload");
    const receipt=JSON.parse(readFileSync(receiptFile,"utf8"));
    if(receipt.schema!==1||receipt.platform!=="win32"||receipt.arch!==process.arch||receipt.file!=="duya-kerneld.exe"||
      !/^[a-f0-9]{64}$/.test(receipt.sha256)||createHash("sha256").update(readFileSync(executable)).digest("hex")!==receipt.sha256)throw deny("Installed Windows Kernel digest mismatch");
    return executable;
  }
  async function ensure(owner:Owner):Promise<Bound>{
    if(!live(owner))throw deny("Windows Harness owner window no longer current");
    if(closing||closeFailed)throw deny(closeFailed?"Native Windows owner outcome unknown; restart Desktop before reuse":"Native Windows owner generation is still closing");
    if(active?.owner===owner)return active;
    if(active||pending)throw deny("Native Windows owner generation already pending");
    const keep=new Set(["systemroot","windir","temp","tmp","localappdata","appdata","userprofile","homedrive","homepath","programdata","systemdrive"]);
    if(options.fixture)keep.add("duya_test_owner_signed_pin");
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>keep.has(key.toLowerCase())));
    const child=spawn(verifiedImage(),[options.fixture?"windows-scoped-owner-fixture":"windows-scoped-owner","--data-dir",options.state],{env,stdio:["pipe","pipe","pipe"],windowsHide:true});
    child.stderr.resume();
    const launch={owner,child};pending=launch;
    try{
      const client=await connectOwnedStdioPreflight(child),health=await client.health();
      if(pending!==launch||!live(owner)||health.protocol_version!=="1"||health.sandbox_backend!=="lpac-registryRead"||
        health.capabilities.length!==1||health.capabilities[0]!=="windows.scoped-harness.v1"){client.close();throw deny("Signed native Windows scoped runtime did not admit this owner");}
      pending=undefined;const bound={owner,client,child};active=bound;
      child.once("exit",()=>{if(active===bound){active=undefined;closeFailed=true;}});return bound;
    }catch(error){if(pending===launch)await close().catch(()=>{});throw error;}
  }
  async function call<T>(bound:Bound,op:string,payload:JsonValue):Promise<T>{
    if(active!==bound||!live(bound.owner))throw deny("Windows owner generation revoked");
    const result=await bound.client.call(op,payload) as T;
    if(active!==bound||!live(bound.owner))throw deny("Windows owner generation revoked");return result;
  }
  async function exclusive<T>(task:()=>Promise<T>):Promise<T>{
    if(operation)throw deny("Another Windows Harness operation is pending");operation=true;
    try{return await task();}finally{operation=false;}
  }
  async function snapshot(bound:Bound):Promise<WindowsScopedSnapshot>{
    const [harnesses,models,actors]=await Promise.all([
      call<{harnesses:WindowsScopedSnapshot["harnesses"]}>(bound,"windows.harness.list",{}),
      call<{models:WindowsScopedModel[]}>(bound,"windows.models.list",{}),
      call<{actors:ActorRecord[]}>(bound,"actors.list",{}),
    ]);return {...harnesses,...models,...actors};
  }
  async function confirmModel(bound:Bound,review:SessionReview){
    if(!review.model)return true;
    if(!review.artifact.requestsDefaultModel)throw deny("This Harness did not request model access");
    const win=live(bound.owner);if(!win)throw deny("Owner changed");
    const result=await dialog.showMessageBox(win,{type:"question",title:"Allow model access?",message:`Allow ${label(review.artifact.name)} to use ${label(review.model.model)}?`,
      detail:`Exact configured resource: ${label(review.model.resource)} (${label(review.model.protocol)})\nEndpoint: ${review.model.endpoint}\nThis session may send its conversation to that model. No filesystem, network, shell or additional provider grants are included.`,buttons:["Cancel","Allow for this session"],defaultId:0,cancelId:0,noLink:true});
    if(active!==bound||!live(bound.owner))throw deny("Owner changed during model approval");
    if(result.response!==1)await call(bound,"windows.session.cancel",{token:review.token});
    return result.response===1;
  }
  async function invoke(owner:Owner,action:unknown,args:unknown[]){
    if(typeof action!=="string")throw deny("Invalid scoped operation");
    const bound=await ensure(owner),win=live(owner);if(!win)throw deny("Owner changed");
    switch(action){
      case "snapshot":if(args.length)throw deny("Invalid snapshot request");return snapshot(bound);
      case "install":return exclusive(async()=>{
        if(args.length)throw deny("Artifact path must be selected by the native dialog");
        const picked=await dialog.showOpenDialog(win,{title:"Select a built single-bundle Harness",properties:["openDirectory"]});
        if(picked.canceled||picked.filePaths.length!==1)return null;
        if(active!==bound||!live(owner))throw deny("Owner changed before review");
        const review=await call<{token:string;preview:WindowsScopedArtifact}>(bound,"windows.harness.inspect",{directory:picked.filePaths[0]});const p=review.preview;
        const result=await dialog.showMessageBox(win,{type:"warning",title:"Trust local Windows Harness?",message:`Install and enable ${label(p.name)} (${label(p.id)})?`,
          detail:`Version: ${label(p.version)}\nProtocol: ${label(p.protocol)}\nDigest: ${p.integrity}\nModels: ${p.requestsDefaultModel?"exact default model, separate session approval":"none"}\nIsolation: LPAC + registryRead. No filesystem, shell, network, workers, MCP or App contributions. Installation does not start code.`,
          buttons:["Cancel","Trust and install"],defaultId:0,cancelId:0,noLink:true});
        if(active!==bound||!live(owner))throw deny("Owner changed during artifact approval");
        if(result.response!==1){await call(bound,"windows.harness.cancel",{token:review.token});return null;}
        return (await call<{installed:WindowsScopedArtifact}>(bound,"windows.harness.install",{token:review.token,integrity:p.integrity})).installed;
      });
      case "disable":return exclusive(async()=>{
        const [id]=args;if(args.length!==1||!identifier(id))throw deny("Invalid artifact ID");
        const item=(await snapshot(bound)).harnesses.find(v=>v.preview.id===id&&v.enabled);if(!item)throw deny("Artifact not enabled");
        const result=await dialog.showMessageBox(win,{type:"warning",title:"Disable Windows Harness?",message:`Disable ${label(item.preview.name)}?`,detail:"This permanently disables this receipt in the current Windows profile, stops its owned actors, and preserves past session records. Re-enable and replace are not yet supported.",buttons:["Cancel","Disable"],defaultId:0,cancelId:0,noLink:true});
        if(active!==bound||!live(owner))throw deny("Owner changed during disable approval");if(result.response!==1)return false;
        const receipt=await call<{disabled:boolean;processes_stopped:boolean}>(bound,"windows.harness.disable",{id});return receipt.disabled&&receipt.processes_stopped;
      });
      case "configureModel":return exclusive(async()=>{
        const [raw]=args;if(args.length!==1||!raw||typeof raw!=="object"||Array.isArray(raw))throw deny("Invalid direct model configuration");
        const p=raw as Record<string,unknown>;
        if(Object.keys(p).sort().join(",")!=="apiKey,baseUrl,model,protocol"||!['openai','anthropic'].includes(String(p.protocol))||typeof p.model!=="string"||!p.model.trim()||p.model.length>240||typeof p.baseUrl!=="string"||p.baseUrl.length>2048||typeof p.apiKey!=="string"||p.apiKey.length>8192)throw deny("Invalid direct model configuration");
        const {model,baseUrl,apiKey,protocol}=p;
        const url=new URL(baseUrl);if(url.username||url.password||url.search||url.hash||!(url.protocol==="https:"||(url.protocol==="http:"&&["127.0.0.1","[::1]","localhost"].includes(url.hostname))))throw deny("Use HTTPS or local loopback HTTP without URL credentials");
        const result=await dialog.showMessageBox(win,{type:"question",title:"Configure exact direct model",message:`Configure ${label(model)}?`,detail:`Endpoint: ${label(baseUrl)}\nThe API key is stored in private native Windows state, not exposed in model listings. One initial profile only; existing credentials are not overwritten. This does not contact the provider.`,buttons:["Cancel","Save direct model"],defaultId:0,cancelId:0,noLink:true});
        if(active!==bound||!live(owner))throw deny("Owner changed during direct model approval");if(result.response!==1)return false;
        await call(bound,"windows.models.configure",{protocol:String(protocol),base_url:baseUrl,model,api_key:apiKey||null});return true;
      });
      case "create":return exclusive(async()=>{
        const [id,resource]=args;if(args.length!==2||!identifier(id)||(resource!==null&&typeof resource!=="string"))throw deny("Invalid session request");
        const item=(await snapshot(bound)).harnesses.find(v=>v.preview.id===id&&v.enabled);if(!item)throw deny("Artifact not enabled");
        const review=await call<SessionReview>(bound,"windows.session.review",{id,integrity:item.preview.integrity,model_resource:resource as string|null,actor_id:null});
        if(review.artifact.id!==id||review.artifact.integrity!==item.preview.integrity||(review.model?.resource??null)!==resource)throw deny("Session review confirmation mismatch");
        if(!await confirmModel(bound,review))return null;
        return call(bound,"windows.session.create",{token:review.token,request_id:randomUUID()});
      });
      case "resume":return exclusive(async()=>{
        const [actorId]=args;if(args.length!==1||!identifier(actorId))throw deny("Invalid session identity");
        const {actor}=await call<{actor:ActorRecord}>(bound,"actors.get",{actor_id:actorId});const metadata=actor.metadata as Record<string,JsonValue>;
        const item=(await snapshot(bound)).harnesses.find(v=>v.enabled&&v.preview.id===metadata.windows_harness_id&&v.preview.integrity===metadata.windows_harness_integrity);if(!item)throw deny("Prior exact receipt is no longer enabled");
        const resource=typeof metadata.windows_model_resource==="string"?metadata.windows_model_resource:null;
        const review=await call<SessionReview>(bound,"windows.session.review",{id:item.preview.id,integrity:item.preview.integrity,model_resource:resource,actor_id:actorId});
        if(review.artifact.id!==item.preview.id||review.artifact.integrity!==item.preview.integrity||(review.model?.resource??null)!==resource)throw deny("Resume review confirmation mismatch");
        if(!await confirmModel(bound,review))return false;
        await call(bound,"windows.session.resume",{token:review.token});return true;
      });
      case "send":{
        const [actorId,text]=args;if(args.length!==2||!identifier(actorId)||typeof text!=="string"||!text.trim()||text.length>16000)throw deny("Invalid session message");
        await call(bound,"channels.send",{actor_id:actorId,priority:"normal",idempotency_key:randomUUID(),payload:{text,prompt:text}});return;
      }
      case "watch":return exclusive(async()=>{
        const [actorId]=args;if(args.length!==1||!identifier(actorId))throw deny("Invalid session watch");
        bound.watchActor=undefined;if(bound.watch){await bound.watch.unwatch();bound.watch=undefined;}
        if(active!==bound||!live(owner))throw deny("Owner revoked");bound.watchActor=actorId;
        bound.watch=await bound.client.journal.watch({actor_id:actorId,from_seq:0},{onEvent:event=>{if(active===bound&&live(owner)&&bound.watchActor===actorId&&event.actor_id===actorId)options.emit(actorId,event);}});return;
      });
      default:throw deny("Unsupported Windows scoped operation");
    }
  }
  return {invoke,ownerChanged,close};
}
