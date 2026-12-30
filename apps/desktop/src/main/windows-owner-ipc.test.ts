import { describe, expect, it, vi } from "vitest";
import type { KernelHealthReply } from "@duya-ai/client-sdk";
import { createWindowsOwnerIpcController, launchWindowsOwnerPreflight } from "./windows-owner-ipc";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { connectOwnerIpcClient } from "../renderer/owner-ipc-client";

const health = { version: "test", protocol_version: "1", capabilities: [] } as unknown as KernelHealthReply;
const call = (id: string, op = "kernel.health") => ({ frame: "call", id, epoch: null, op, payload: {} });

describe("native owner Electron IPC transport foundation", () => {
  it("binds the renderer SDK to the Main-owned generation, not a WS token", async () => {
    const registry = createWindowsOwnerIpcController();
    const owner = {};
    const native = { health: vi.fn(async () => health), close: vi.fn() };
    const endpoint = await registry.bindPreflight(owner, native);
    const client = await connectOwnerIpcClient({
      getEndpoint: async () => endpoint, restart: async () => endpoint,
      ownerExchange: (session, frame) => registry.exchange(owner, session, frame),
      ownerClose: async session => registry.close(owner, session),
    }, endpoint);
    await expect(client.health()).resolves.toEqual(health);
    await expect(client.actors.spawn({} as never)).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    expect(native.health).toHaveBeenCalledTimes(2);
    await expect(registry.exchange({}, endpoint.ownerSession, call("wrong"))).rejects.toThrow("unavailable");
    client.close();
    expect(native.close).toHaveBeenCalledTimes(1);
    await expect(registry.exchange(owner, endpoint.ownerSession, call("late"))).rejects.toThrow("unavailable");
  });

  it("revokes an in-flight receipt on renderer navigation", async () => {
    const registry = createWindowsOwnerIpcController();
    let resolve!: (value: KernelHealthReply) => void;
    const native = { health: vi.fn(async () => health).mockImplementationOnce(async () => health)
      .mockImplementationOnce(() => new Promise<KernelHealthReply>(done => { resolve = done; })), close: vi.fn() };
    const owner = {};
    const endpoint = await registry.bindPreflight(owner, native);
    const pending = registry.exchange(owner, endpoint.ownerSession, call("pending"));
    registry.ownerChanged(owner);
    resolve(health);
    await expect(pending).rejects.toThrow("unavailable");
    expect(native.close).toHaveBeenCalledTimes(1);
  });

  it("rejects a mismatched receipt in the renderer without retry", async () => {
    const registry = createWindowsOwnerIpcController();
    const owner = {};
    const endpoint = await registry.bindPreflight(owner, { health: async () => health, close() {} });
    const exchange = vi.fn(async () => ({ frame: "reply" as const, id: "wrong", ok: true, result: null, error: null }));
    const close = vi.fn(async () => {});
    const client = await connectOwnerIpcClient({ getEndpoint: async () => endpoint, restart: async () => endpoint, ownerExchange: exchange, ownerClose: close }, endpoint);
    await expect(client.health()).rejects.toThrow();
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

const nativePreflight = process.env.DUYA_NATIVE_OWNER_PREFLIGHT;
it.skipIf(process.platform !== "win32" || !nativePreflight)(
  "native Windows SDK child reaches the Desktop owner IPC and renderer adapter", async () => {
    const root = await mkdtemp(join(process.env.LOCALAPPDATA!, "duya-desktop-owner-"));
    const state = join(root, "fresh IPC state");
    const registry = createWindowsOwnerIpcController();
    try {
      const native = await launchWindowsOwnerPreflight(nativePreflight!, state);
      const frameOwner = {};
      const endpoint = await registry.bindPreflight(frameOwner, native);
      const renderer = await connectOwnerIpcClient({
        getEndpoint: async () => endpoint, restart: async () => endpoint,
        ownerExchange: (session, frame) => registry.exchange(frameOwner, session, frame),
        ownerClose: async session => registry.close(frameOwner, session),
      }, endpoint);
      const health = await renderer.health();
      expect(health.protocol_version).toBe("1");
      expect(health.capabilities).toEqual([]);
      expect((await stat(join(state, "kernel.db"))).isFile()).toBe(true);
      await expect(renderer.actors.spawn({} as never)).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
      registry.ownerChanged(frameOwner);
      await expect(renderer.health()).rejects.toThrow();
      renderer.close();
    } finally {
      registry.revoke();
      await rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  }, 45000,
);


const nativeActorFixture=process.env.DUYA_NATIVE_OWNER_ACTOR_FIXTURE;
it.skipIf(process.platform!=="win32"||!nativeActorFixture)(
  "native Windows owner scheduler reaches Main registry and renderer journal adapter",async()=>{
    const {spawn}=await import("node:child_process");
    const {connectOwnedStdioPreflight}=await import("@duya-ai/client-sdk");
    const root=await mkdtemp(join(process.env.LOCALAPPDATA!,"duya-desktop-actor-"));
    const registry=createWindowsOwnerIpcController();
    const owner={};
    const child=spawn(nativeActorFixture!,["windows-owner-actor-fixture","--data-dir",join(root,"fresh state")],
      {stdio:["pipe","pipe","pipe"],windowsHide:true});
    child.stderr.resume();
    const actor_id="windows-owner-fixture-echo";
    try{
      const native=await connectOwnedStdioPreflight(child);
      let listener:((frame:import("@duya-ai/protocol").WireFrame)=>void)|undefined;
      const endpoint=await registry.bindActorFixture(owner,native,(session,frame)=>{
        if(session===endpoint.ownerSession)listener?.(frame);
      });
      const renderer=await connectOwnerIpcClient({
        getEndpoint:async()=>endpoint,restart:async()=>endpoint,
        ownerExchange:(session,frame)=>registry.exchange(owner,session,frame),
        ownerClose:async session=>registry.close(owner,session),
        ownerPush:(session,callback)=>{
          expect(session).toBe(endpoint.ownerSession);
          listener=callback;
          return ()=>{listener=undefined;};
        },
      },endpoint);
      await expect(renderer.call("actors.get",{actor_id:"wrong"})).rejects.toMatchObject({code:"CAPABILITY_DENIED"});
      let received!: (event:import("@duya-ai/protocol").JournalEvent)=>void;
      const event=new Promise<import("@duya-ai/protocol").JournalEvent>(resolve=>{received=resolve;});
      const watch=await renderer.journal.watch({actor_id,from_seq:0},{onEvent:item=>{
        if(item.event_type==="fixture.echo")received(item);
      }});
      await renderer.call("channels.send",{actor_id,priority:"normal",idempotency_key:"fixture-start",payload:{question:"fixture request"}});
      expect((await event).payload).toEqual({answer:"echo: fixture request"});
      await watch.unwatch();
      registry.ownerChanged(owner);
      await expect(renderer.health()).rejects.toThrow();
      renderer.close();
    }finally{
      registry.revoke();
      if(child.exitCode===null)child.kill();
      await rm(root,{recursive:true,force:true,maxRetries:30,retryDelay:100});
    }
  },45000,
);
