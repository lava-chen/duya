import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ReflectionClient } from "./port.mts";
import { digest, fields, identifier, prose } from "../model.mts";
import { startMemoryProvider, type MemorySession, MEMORY_PREFIX, MEMORY_RESOURCE } from "../provider.mts";
import { createReflectionSession } from "../reflection.mts";
import type { MemoryStore } from "../store.mts";
import { isolatedSpec, isTerminalCommit, readTerminalEvent } from "./dispatch.mts";

type Client=ReflectionClient;
export async function runReflectionActor(client:Client,store:MemoryStore,evidence:unknown,
  options:{bundle:string;profile:string;goal?:string;timeoutMs?:number;
    /** Reuse an already-registered provider in a long-lived host. */
    providerBindings?:Map<string,MemorySession>}) {
  const profile=identifier(options.profile,"local model profile");
  const goal=prose(options.goal??"Capture useful durable lessons, resolve evidenced conflicts, or synthesize a wiki topic","goal",400);
  const session=createReflectionSession(store,evidence);
  const dir=options.providerBindings?undefined:await mkdtemp(join(tmpdir(),"dream-reflect-"));
  const bindings=options.providerBindings??new Map<string,MemorySession>();
  let provider:Awaited<ReturnType<typeof startMemoryProvider>>|undefined;
  let registered=false,actorId:string|undefined,terminal=false;
  try{
    if(dir){
      const socket=join(dir,"p.sock");
      provider=await startMemoryProvider(socket,bindings);
      await client.resources.registerProvider({prefix:MEMORY_PREFIX,endpoint:{type:"unix_socket",path:socket},descriptors:provider.descriptors});
      registered=true;
    }
    const spec=isolatedSpec(options.bundle);
    const name="duya-reflect-"+digest(spec).slice(0,24);
    await client.harnesses.register(name,spec);
    const key="reflect-"+randomUUID();
    const allow=(resource_pattern:string,actions:string[])=>({resource_pattern,actions,policy:"allow" as const, constraints:{path_prefixes:null,allowed_hosts:null,allowed_methods:null,allowed_programs:null,allowed_harnesses:null,max_timeout_ms:null,max_bytes:null,allowed_secrets:null,extra:null},expires_at_ms:null});
    const {actor_id}=await client.actors.spawn({harness_spec:{type:"template",name},mounts:[],
      grants:[allow(MEMORY_RESOURCE,["reflect_read","reflect_stage"]),allow("/models/"+profile,["complete"])],
      correlation_id:key,idempotency_key:key,metadata:{protocol:"duya.dreaming.reflect/v1"}});
    actorId=actor_id;
    bindings.set(actorId,{store,reflectionStep:session.step});
    await client.channels.send({actor_id,priority:"normal",payload:{profile,goal:`${goal}\nAvailable session IDs: ${session.sessions.join(", ")}`},
      idempotency_key:key});
    const end=Date.now()+(options.timeoutMs??120000);
    for(;Date.now()<end;await delay(75)){
      const {actor}=await client.actors.get(actor_id);
      if(actor.status==="FAILED"){terminal=true;throw new Error("Reflection actor failed");}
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
      return {...result,actor_id};
    }
    throw new Error("Reflection timed out");
  }finally{
    if(actorId){
      bindings.delete(actorId);
      if(!terminal) await client.actors.kill(actorId,"reflection controller stopped").catch(()=>{});
    }
    if(registered)await client.resources.unregisterProvider(MEMORY_PREFIX).catch(()=>{});
    await provider?.close();
    if(dir)await rm(dir,{recursive:true,force:true});
  }
}
