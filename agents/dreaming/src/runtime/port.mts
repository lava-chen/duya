import type { ActorRecord, ClientListActorEntriesReply, ClientSpawnActorRequest, HarnessSpec, JournalEvent, JsonValue, RegisterProviderRequest } from "@duya-ai/protocol";

/** Host-facing port; agents depend on protocol DTOs, never on Client transports. */
export interface DreamingClient {
  harnesses:{register(name:string,spec:HarnessSpec):Promise<unknown>};
  actors:{
    spawn(req:Partial<ClientSpawnActorRequest>&{harness_spec:HarnessSpec;idempotency_key:string}):Promise<{actor_id:string}>;
    get(actorId:string):Promise<{actor:ActorRecord}>;
    list(req?:{limit?:number;before_created_at_ms?:number;before_actor_id?:string}):Promise<{actors:ActorRecord[]}>;
    entries(req:{actor_id:string;after_seq:number;limit:number}):Promise<ClientListActorEntriesReply>;
  };
  channels:{send(req:{actor_id:string;payload:JsonValue;priority:"normal";idempotency_key:string}):Promise<unknown>};
  journal:{watch(req:{actor_id:string;from_seq:number;include_ephemeral:boolean},
    handlers:{onEvent:(event:JournalEvent)=>void}):Promise<{unwatch():Promise<void>}>};
}
export interface ReflectionClient extends DreamingClient {
  actors:DreamingClient["actors"]&{kill(actorId:string,reason:string):Promise<unknown>};
  effects?:{list(actorId:string,status:"FAILED"):Promise<{effects:readonly {error:{code:string}|null}[]}>};
  resources:{registerProvider(spec:RegisterProviderRequest):Promise<unknown>;unregisterProvider(prefix:string):Promise<unknown>};
}
