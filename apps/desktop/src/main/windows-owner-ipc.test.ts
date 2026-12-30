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
