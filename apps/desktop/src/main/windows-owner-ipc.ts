// The Main process owns the native helper and renderer generation. The
// renderer receives neither a raw pipe address nor authority to mount actors.
// Windows product activation is still gated; this controller only exposes
// the health preflight until other operations have independently passed.

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { connectOwnedStdioPreflight } from "@duya-ai/client-sdk";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { JsonValue, WireFrame, JournalEvent } from "@duya-ai/protocol";
import type { NativeOwnerEndpoint } from "../shared/ipc-contract";

type NativeHealthClient = Pick<KernelClient, "health" | "close">;
type FixtureWatch = Awaited<ReturnType<KernelClient["journal"]["watch"]>>;
type FixtureScope = { client: KernelClient; emit: (session: string, frame: WireFrame) => void; watch?: FixtureWatch; starting: boolean };
type Bound = { owner: object; session: string; client: NativeHealthClient; pending: Set<string>; fixture?: FixtureScope };
const FIXTURE_ACTOR = "windows-owner-fixture-echo";
const MAX_PENDING = 8;

export function createWindowsOwnerIpcController() {
  let active: Bound | undefined;
  let binding: { owner: object; client: NativeHealthClient } | undefined;
  function revoke() {
    const previous = active, pending = binding;
    active = undefined;
    binding = undefined;
    previous?.client.close();
    pending?.client.close();
  }
  function current(owner: object, token: unknown) {
    if (!active || owner !== active.owner || token !== active.session) throw new Error("Native owner session unavailable");
    return active;
  }
  const controller = {
    // Main-only: caller must supply the actual process-paired native SDK
    // client after validating its installed launch and receipt. No renderer
    // method creates or selects this client. This is not a ready product endpoint.
    async bindPreflight(owner: object, client: NativeHealthClient): Promise<NativeOwnerEndpoint> {
      revoke();
      const pending = { owner, client };
      binding = pending;
      try {
        const health = await client.health();
        if (binding !== pending) throw new Error("Native owner binding revoked");
        if (!health.version || health.protocol_version !== "1" ||
            !Array.isArray(health.capabilities) || health.capabilities.length !== 0) {
          throw new Error("Invalid Windows owner preflight receipt");
        }
        const session = randomUUID();
        binding = undefined;
        active = { owner, session, client, pending: new Set() };
        return { transport: "owner-ipc", mode: "embedded", ownerSession: session };
      } catch (error) {
        if (binding === pending) revoke();
        throw error;
      }
    },
    /** Only trusted Main test embedding can opt in. The native binary must
     * separately have the default-off windows-runtime-fixture feature. */
    async bindActorFixture(owner: object, client: KernelClient, emit: FixtureScope["emit"]): Promise<NativeOwnerEndpoint> {
      const endpoint = await controller.bindPreflight(owner,client);
      const bound=current(owner,endpoint.ownerSession);
      bound.fixture={client,emit,starting:false};
      return endpoint;
    },
    async exchange(owner: object, token: unknown, input: unknown): Promise<WireFrame> {
      const bound = current(owner, token);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid native owner frame");
      const frame = input as Record<string, unknown>;
      // Only bounded primitive ids/ops and an empty health payload are allowed.
      if (frame.frame !== "call" || frame.epoch !== null ||
          typeof frame.id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(frame.id) ||
          typeof frame.op !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(frame.op)) {
        throw new Error("Invalid native owner frame");
      }
      const id = frame.id;
      if (frame.op !== "kernel.health") {
        if (bound.fixture) return fixtureExchange(bound,owner,token,frame,id);
        return { frame: "reply", id, ok: false, result: null, error: {
          code: "CAPABILITY_DENIED", message: "Windows owner preflight is health only", retryable: false, details: null,
        } };
      }
      if (!frame.payload || typeof frame.payload !== "object" || Array.isArray(frame.payload) ||
          Object.keys(frame.payload).length !== 0 || Object.keys(frame).length !== 5) {
        throw new Error("Invalid native owner health payload");
      }
      if (bound.pending.has(id) || bound.pending.size >= MAX_PENDING) throw new Error("Native owner admission limit");
      bound.pending.add(id);
      try {
        const health = await bound.client.health();
        // Navigation, shutdown or restart must revoke the original generation,
        // including a call which completed after the renderer was replaced.
        if (current(owner, token) !== bound) throw new Error("Native owner generation revoked");
        if (!Array.isArray(health.capabilities) || health.capabilities.length !== 0) {
          revoke();
          throw new Error("Unexpected Windows preflight capabilities");
        }
        return { frame: "reply", id, ok: true, result: health as unknown as JsonValue, error: null };
      } finally { bound.pending.delete(id); }
    },
    close(owner: object, token: unknown) { current(owner, token); revoke(); },
    ownerChanged(owner: object) { if (active?.owner === owner || binding?.owner === owner) revoke(); },
    revoke,
  };
  async function fixtureExchange(bound:Bound,owner:object,token:unknown,frame:Record<string,unknown>,id:string):Promise<WireFrame>{
    const fixture=bound.fixture!;
    const p=frame.payload as Record<string,unknown> | undefined;
    const deny=():WireFrame=>({frame:"reply",id,ok:false,result:null,error:{
      code:"CAPABILITY_DENIED",message:"Windows owner fixture scope denied",retryable:false,details:null,
    }});
    if(!p||typeof p!=="object"||Array.isArray(p)||Object.keys(frame).length!==5)throw new Error("Invalid Windows fixture payload");
    const exact=p.actor_id===FIXTURE_ACTOR;
    const op=frame.op;
    if(!((op==="actors.get"&&exact)||
      (op==="channels.send"&&exact&&p.idempotency_key==="fixture-start"&&p.priority==="normal"&&
        JSON.stringify(p.payload)==='{"question":"fixture request"}')||
      (op==="journal.watch"&&exact&&!p.include_children&&!p.include_ephemeral&&!fixture.watch&&!fixture.starting&&
        typeof p.from_seq==="number"&&Number.isSafeInteger(p.from_seq)&&p.from_seq>=0)||
      (op==="journal.unwatch"&&fixture.watch&&fixture.watch.subscriptionId===p.subscription_id)))return deny();
    if(bound.pending.has(id)||bound.pending.size>=MAX_PENDING)throw new Error("Native owner admission limit");
    bound.pending.add(id);
    try{
      let result:JsonValue;
      if(op==="journal.watch"){
        fixture.starting=true;
        let early:JournalEvent[]=[];
        let bytes=0;
        const deliver=(event:JournalEvent)=>{
          if(active!==bound||event.actor_id!==FIXTURE_ACTOR)return;
          if(!fixture.watch){
            if(!fixture.starting)return;
            bytes+=Buffer.byteLength(JSON.stringify(event));
            if(early.length>=64||bytes>1024*1024){revoke();return;}
            early.push(event);
          }else{
            try{fixture.emit(bound.session,{frame:"push",kind:"journal_event",subscription_id:fixture.watch.subscriptionId,event});}
            catch{revoke();}
          }
        };
        try {
          const watch=await fixture.client.journal.watch({actor_id:FIXTURE_ACTOR,from_seq:p.from_seq as number},{onEvent:deliver});
          if(current(owner,token)!==bound)throw new Error("Native owner generation revoked");
          fixture.watch=watch;
          // The renderer SDK already buffers early correlated events while
          // a journal subscription is awaiting its reply.
          for(const event of early)deliver(event);
          result={subscription_id:watch.subscriptionId};
        }finally{fixture.starting=false;early=[];}
      }else if(op==="journal.unwatch"){
        const watch=fixture.watch!;
        fixture.watch=undefined;
        await watch.unwatch();
        result={ok:true};
      }else{
        result=await fixture.client.call(op as string,p);
      }
      if(current(owner,token)!==bound)throw new Error("Native owner generation revoked");
      return {frame:"reply",id,ok:true,result,error:null};
    }finally{bound.pending.delete(id);}
  }
  return controller;
}

/** Main-only diagnostic launcher for a new isolated state root. Its caller
 * supplies the verified bundled executable; publisher/retained package path
 * trust remains a separate product gate. No renderer can invoke this method. */
export async function launchWindowsOwnerPreflight(executable: string, freshState: string) {
  const ordinaryLocal = (path: string) => isAbsolute(path) && /^[A-Za-z]:[\\/]/.test(path) &&
    !path.split(/[\\/]/).includes("..");
  if (process.platform !== "win32" || !ordinaryLocal(executable) || !ordinaryLocal(freshState)) {
    throw new Error("Windows native owner preflight requires absolute local paths");
  }
  // Diagnostic child does not need provider credentials, proxy variables,
  // Desktop connector secrets, or PATH binary resolution.
  const keep = new Set(["systemroot", "windir", "temp", "tmp", "userprofile", "localappdata", "appdata"]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.has(key.toLowerCase())));
  const child = spawn(executable, ["windows-owner-stdio-preflight", "--data-dir", freshState], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  // Never include daemon stderr or user configuration in renderer replies.
  child.stderr.resume();
  try { return await connectOwnedStdioPreflight(child); }
  catch (error) { child.kill(); throw error; }
}
