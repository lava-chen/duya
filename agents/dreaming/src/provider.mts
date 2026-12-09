import { scopedStoreId, type MemoryScope } from "./governance/scope.mts";
import { createServer } from "node:net";
import { chmod, lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { openMemoryHierarchy } from "./hierarchy.mts";
import { fields, identifier, prose, refKey, sourceRef } from "./model.mts";
import { searchTrace, TRACE_QUERY_MAX_BYTES } from "./trace-search.mts";
import type { MemoryStore } from "./store.mts";
import type { ResourceDescriptor } from "@duya-ai/protocol";

export const MEMORY_RESOURCE="/ext/memory/project";
export const MEMORY_PREFIX="/ext/memory/";
export class MemoryProviderError extends Error {
  constructor(readonly memoryCode: "PERMISSION_DENIED" | "SCOPE_DENIED" | "VERSION_EXPIRED" | "INVALID_ARGUMENT") {
    super("Memory request denied or invalid");
  }
}
export const memoryActions=["wiki","page","note","trace","propose","reflect_read","reflect_stage","startup"] as const;
export const memoryDescriptors=(resource=MEMORY_RESOURCE)=>memoryActions.map(action=>({
  resource,action,description:`Scoped project memory: ${action}`,
  args_schema:{type:"object"},result_schema:null,fast_path:action!=="propose"&&action!=="reflect_stage",side_effect:action==="propose"||action==="reflect_stage",
}));
export type MemorySession = {
  store:MemoryStore; version?:number; scope?:MemoryScope; readEvidence?:()=>unknown;
  /** Host policy, never set by model-supplied arguments. */
  allowProposal?:boolean;
  startup?: { summary: string; epoch: number; served?: boolean };
  reflectionStep?:(action:unknown)=>unknown;
};
export function createMemoryProvider(bindings:ReadonlyMap<string,MemorySession>){
  return (actorId:string,action:string,raw:unknown)=>{
    const session=bindings.get(actorId);
    if(!session) throw new Error("Memory actor is not authorized");
    const args=fields(raw,"memory request");
    if(["project_id","actor_id","path","version"].some(k=>Object.hasOwn(args,k))) throw new Error("Memory scope is host-bound");
    const {store,version}=session;
    if (session.scope && store.projectId!==scopedStoreId(session.scope)) throw new Error("Memory scope binding mismatch");
    const reader=openMemoryHierarchy(store,store.projectId,version);
    switch(action){
      case "startup": {
        const startup = session.startup;
        if (!startup) throw new Error("Memory startup is not authorized");
        if (!startup.served && store.currentRevocationEpoch() !== startup.epoch) startup.summary = "";
        startup.served = true;
        return { summary: startup.summary };
      }
      case "reflect_read":
      case "reflect_stage":
        if(!session.reflectionStep || (args.action==="finish")!==(action==="reflect_stage"))
          throw new Error("Reflection capability denied");
        return session.reflectionStep(args);
      case "wiki":return reader.wiki(prose(args.query,"query",160),6);
      case "page":return reader.page(identifier(args.topic,"topic"),0,4);
      case "note":return reader.get(identifier(args.entry_id,"entry ID"));
      case "trace":
        if(!session.readEvidence) throw new Error("No authorized evidence collection");
        return searchTrace(store,session.readEvidence(),prose(args.query,"trace query",TRACE_QUERY_MAX_BYTES),4);
      case "propose": {
        if(!session.readEvidence||!session.allowProposal) throw new Error("Memory proposals denied");
        const ref=sourceRef(args);
        const plan=store.plan(session.readEvidence(),"reflection/v1");
        const head_version=store.pinVersion();
        // The operator binds an approved evidence collection to the actor; the
        // foreground model supplies a claim, not a path or source payload.
        const result=store.stageReflection(plan,head_version,[{kind:"note",key:args.key,category:args.category,value:args.value,
          evidence:[{...ref,quote:args.quote}],related_keys:[],checks:null}],new Set([refKey(ref)]),new Set());
        return {candidate_id:result.candidate_id, staging:"awaiting_operator_review"};
      }
      default:throw new Error("Unknown memory action");
    }
  };
}

export async function startMemoryProvider(socketPath:string,bindings:ReadonlyMap<string,MemorySession>,resource=MEMORY_RESOURCE){
  return startMemoryProviderServer(socketPath, resource, createMemoryProvider(bindings), memoryDescriptors(resource));
}

/** Host-owned transport: the caller must keep its socket inaccessible to Harnesses. */
export async function startMemoryProviderServer(socketPath:string,resource:string,
  invoke:(actorId:string,action:string,args:unknown)=>unknown,
  descriptors:ResourceDescriptor[]){
  const parent=await lstat(dirname(socketPath));
  if(!parent.isDirectory()||parent.uid!==process.getuid?.()||(parent.mode&0o077)!==0) throw new Error("Provider socket requires an owner-only directory");
  const s=createServer(conn=>{
    conn.setTimeout(4000,()=>conn.destroy());
    conn.on("error",()=>{});
    const chunks:Buffer[]=[];let bytes=0,processed=false;
    conn.on("data",(part:Buffer)=>{
      if(processed)return;
      bytes+=part.length;
      if(bytes>8192){conn.destroy();return;}
      chunks.push(part);
      if(!part.includes(10))return;
      processed=true;
      let id:unknown=null;
      try{
        const frame=fields(JSON.parse(Buffer.concat(chunks).toString("utf8").split("\n",1)[0]!),"provider call");
        id=frame.id;
        const payload=fields(frame.payload,"provider payload");
        if(frame.op!=="provider.invoke"||frame.frame!=="call"||typeof id!=="string"||payload.resource!==resource) throw new Error("Invalid memory call");
        const value=invoke(identifier(payload.actor_id,"actor id"),identifier(payload.action,"action"),payload.args);
        const body=JSON.stringify({frame:"reply",id,ok:true,result:{output:value}});
        if(Buffer.byteLength(body)>32*1024) throw new Error("Memory output exceeds limit");
        conn.end(body+"\n");
      }catch(error){
        const memoryCode = error instanceof MemoryProviderError ? error.memoryCode : undefined;
        const code = memoryCode === "PERMISSION_DENIED" || memoryCode === "SCOPE_DENIED" ? "CAPABILITY_DENIED" :
          memoryCode === "INVALID_ARGUMENT" ? "INVALID_ARGUMENT" : memoryCode === "VERSION_EXPIRED" ? "VERSION_CONFLICT" : "DRIVER_ERROR";
        conn.end(JSON.stringify({frame:"reply",id,ok:false,error:{code,message:"Memory request denied or invalid",retryable:false,
          ...(memoryCode ? {details:{memory_code:memoryCode}} : {})}})+"\n");
      }
    });
  });
  await new Promise<void>((ok,err)=>{s.once("error",err);s.listen(socketPath,()=>{s.removeListener("error",err);ok();});});
  try { await chmod(socketPath,0o600); } catch(e) {s.close();throw e;}
  return {close:()=>new Promise<void>((ok,err)=>s.close(e=>e?err(e):ok())),descriptors};
}
