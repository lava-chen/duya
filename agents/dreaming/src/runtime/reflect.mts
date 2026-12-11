import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ReflectionClient } from "./port.mts";
import { digest, fields, identifier, prose } from "../model.mts";
import { startMemoryProvider, type MemorySession, MEMORY_RESOURCE } from "../provider.mts";
import { createReflectionSession } from "../reflection.mts";
import type { ExtractionPlan, MemoryStore } from "../store.mts";
import { isolatedSpec, isTerminalCommit, readTerminalEvent } from "./dispatch.mts";

import type { AutoLease } from "../auto/ledger.mts";
import { parseReflectionModelResource, reflectionJobPrefix, reflectionJobResource } from "./reflection-checkpoint.mts";

type Client=ReflectionClient;
export class ReflectionFailure extends Error {
  constructor(readonly reason: "model_timeout" | "driver_error" | "actor_failed" | "reflection_timeout") {
    super("Reflection failed: " + reason);
  }
}
export { reflectionJobPrefix, reflectionModelPrefix } from "./reflection-checkpoint.mts";
export async function runReflectionActor(client:Client,store:MemoryStore,evidence:unknown,
  options:{bundle:string;program?:string;profile:string;goal?:string;timeoutMs?:number;
    /** Recover a known Actor using the same freshly authorized operator input; never spawn on resume. */
    resumeActorId?:string;
    approvedCodingPlan?:ExtractionPlan;
    automatic?: { lease:AutoLease; authorized:()=>boolean; modelResource?:string };
    signal?: AbortSignal;
    exportAuthorized?: () => boolean;
    onAssignedActor?:(actorId:string)=>void;
    /** An active Host may dedicate a template to its own service lifetime. */
    templateName?: string;
    /** Reuse an already-registered provider in a long-lived host. */
    providerBindings?:Map<string,MemorySession>}) {
  options.signal?.throwIfAborted();
  if (options.automatic && (options.resumeActorId || options.providerBindings || !options.approvedCodingPlan))
    throw new Error("Automatic reflection requires a new, privately bound Actor with a frozen plan");
  const profile=identifier(options.profile,"local model profile");
  const goal=prose(options.goal??"Capture useful durable lessons, resolve evidenced conflicts, or synthesize a wiki topic","goal",400);
  const spec=isolatedSpec(options.bundle,options.program);
  const name=options.templateName === undefined ? "duya-reflect-"+digest(spec).slice(0,24) :
    identifier(options.templateName,"reflection template");
  if (!name.startsWith("duya-reflect-")) throw new Error("Invalid reflection template");
  const resumed=options.resumeActorId===undefined?undefined:
    (await client.actors.get(identifier(options.resumeActorId,"reflection Actor ID"))).actor;
  if(resumed&&(resumed.parent_actor_id!==null||resumed.fork_source!==null||
      resumed.harness_spec.type!=="template"||resumed.harness_spec.name!==name||resumed.mounts.length!==0))
    throw new Error("Actor does not belong to the requested reflection");
  const key=resumed?identifier(resumed.root_correlation_id,"reflection job"):options.automatic?.lease.key ?? "reflect-"+randomUUID();
  const prefix=reflectionJobPrefix(key);
  const resource=options.providerBindings?MEMORY_RESOURCE:reflectionJobResource(key);
  const modelResource=parseReflectionModelResource(options.automatic?.modelResource,key,profile);
  const session=createReflectionSession(store,evidence,{key,profile,goal},options.approvedCodingPlan,options.automatic,options.exportAuthorized);
  if(resumed){
    const meta=fields(resumed.metadata,"reflection Actor binding");
    if(meta.protocol!=="duya.dreaming.reflect/v1"||meta.reflection_binding!==session.binding||meta.reflection_resource!==resource)
      throw new Error("Reflection Actor binding changed; cannot resume with different evidence or policy");
  }
  const controller=randomUUID();
  store.claimReflectionController(key,controller);
  let dir:string|undefined;
  const bindings=options.providerBindings??new Map<string,MemorySession>();
  let provider:Awaited<ReturnType<typeof startMemoryProvider>>|undefined;
  let registered=false,actorId:string|undefined,terminal=false,bound=false;
  try{
    if(!options.providerBindings){
      dir=await mkdtemp(join(tmpdir(),"dream-reflect-"));
      // Only a verified explicit resume can replace a job's own isolated
      // Unix endpoint left by a dead controller. Never replace /ext/memory/.
      if(resumed)await client.resources.unregisterProvider(prefix);

      const socket=join(dir,"p.sock");
      provider=await startMemoryProvider(socket,bindings,resource);
      await client.resources.registerProvider({prefix,disconnect_with_owner: !!options.automatic,endpoint:{type:"unix_socket",path:socket},descriptors:provider.descriptors});
      registered=true;
    }
    if(!resumed||!["TERMINATED","FAILED"].includes(resumed.status))await client.harnesses.register(name,spec);
    const allow=(resource_pattern:string,actions:string[])=>({resource_pattern,actions,policy:"allow" as const, constraints:{path_prefixes:null,allowed_hosts:null,allowed_methods:null,allowed_programs:null,allowed_harnesses:null,max_timeout_ms:null,max_bytes:null,allowed_secrets:null,extra:null},expires_at_ms:null});
    const actor_id=resumed?.actor_id??(await client.actors.spawn({harness_spec:{type:"template",name},mounts:[],
      grants:[allow(resource,["reflect_read","reflect_stage"]),allow(modelResource ?? "/models/"+profile,["complete"])],
      correlation_id:key,idempotency_key:key,metadata:{protocol:"duya.dreaming.reflect/v1",reflection_binding:session.binding,reflection_resource:resource}})).actor_id;
    actorId=actor_id;
    if(bindings.has(actorId))throw new Error("Reflection Actor is already bound by this provider");
    bindings.set(actorId,{store,reflectionStep:session.step});bound=true;
    options.automatic && store.autoDream.assign(options.automatic.lease, actorId, Date.now());
    options.onAssignedActor?.(actorId);
    options.signal?.throwIfAborted();
    if(!resumed||resumed.latest_cp_seq===0&&resumed.last_channel_seq===0)
      await client.channels.send({actor_id,priority:"normal",payload:{profile,key,resource,...(modelResource ? {modelResource} : {})},idempotency_key:key});
    const end=Date.now()+(options.timeoutMs??120000);
    for(;Date.now()<end;await delay(75, undefined, { signal: options.signal })){
      options.signal?.throwIfAborted();
      const {actor}=await client.actors.get(actor_id);
      if(actor.status==="FAILED"){
        terminal=true;
        const errors=(await client.effects?.list(actor_id,"FAILED").catch(()=>undefined))?.effects ?? [];
        // Never persist effect requests or raw provider exception strings.
        const codes=errors.map(effect=>effect.error?.code);
        throw new ReflectionFailure(codes.includes("DRIVER_TIMEOUT") ? "model_timeout" :
          codes.includes("DRIVER_ERROR") ? "driver_error" : "actor_failed");
      }
      if(actor.status!=="TERMINATED")continue;
      terminal=true;
      const event=await readTerminalEvent(client,actor);
      if(!isTerminalCommit(actor,event)) throw new Error("Reflection actor did not commit normally");
      const entries=await client.actors.entries({actor_id,limit:2,after_seq:0});
      const first=entries.entries[0];
      if(entries.entries.length===1&&first?.kind==="dreaming.reflection.failure"&&
        fields(first.data,"reflection failure").code==="REVOKED")
        throw new Error("Reflection evidence revoked; start a new session");
      const result=session.result();
      if(!result||entries.entries.length!==1||entries.entries[0]?.kind!=="dreaming.reflection.receipt"||
        fields(entries.entries[0].data,"reflection receipt").candidate_id!==result.candidate_id) throw new Error("Invalid reflection receipt");
      options.signal?.throwIfAborted();
      const committed = options.automatic ? session.commit() : result;
      return {...committed,actor_id};
    }
    throw new ReflectionFailure("reflection_timeout");
  }finally{
    if(actorId&&bound){
      bindings.delete(actorId);
      if(!terminal) await client.actors.kill(actorId,"reflection controller stopped").catch(()=>{});
    }
    try{
      if(registered)await client.resources.unregisterProvider(prefix).catch(()=>{});
      await provider?.close();
      if(dir)await rm(dir,{recursive:true,force:true});
    }finally{store.releaseReflectionController(key,controller);}
  }
}
