import { describe, expect, it, vi } from "vitest";
import { InfrastructureServices } from "./services.js";

describe("infrastructure plugin services", () => {
  it("starts only trusted active factories and closes them on disable", async () => {
    const close = vi.fn(async () => {});
    const factory = vi.fn(async (_signal: AbortSignal) => ({ close }));
    const services = new InfrastructureServices(new Map([["builtin:dreaming", factory]]));
    await services.reconcile(["untrusted:other"]);
    expect(factory).not.toHaveBeenCalled();
    await services.reconcile(["builtin:dreaming"]);
    await services.reconcile(["builtin:dreaming"]);
    expect(factory).toHaveBeenCalledOnce();
    expect(services.get("builtin:dreaming")).toEqual({ close });
    const signal = factory.mock.calls[0]![0];
    const disabling = services.reconcile([]);
    expect(signal.aborted).toBe(true);
    expect(services.get("builtin:dreaming")).toBeUndefined();
    await disabling;
    expect(close).toHaveBeenCalledOnce();
    await services.close();
    await expect(services.reconcile([])).rejects.toThrow(/disposed/);
  });

  it("aborts a start that was disabled before it completed", async () => {
    let finish!: () => void;
    let started!: () => void;
    const starting = new Promise<void>(resolve => { started = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const close = vi.fn(async () => {});
    const factory = vi.fn(async (_signal: AbortSignal) => { started(); await wait; return { close }; });
    const services = new InfrastructureServices(new Map([["plugin", factory]]));
    const enabling = services.reconcile(["plugin"]);
    await starting;
    const disabling = services.reconcile([]);
    expect(factory.mock.calls[0]![0].aborted).toBe(true);
    finish();
    await Promise.all([enabling, disabling]);
    expect(close).toHaveBeenCalledOnce();
    await services.close();
  });

  it("does not start a replacement until a failed shutdown succeeds", async () => {
    let fail = true;
    const close = vi.fn(async () => { if (fail) throw new Error("busy"); });
    const factory = vi.fn(async () => ({ close }));
    const services = new InfrastructureServices(new Map([["plugin", factory]]));
    await services.reconcile(["plugin"]);
    await expect(services.reconcile([])).rejects.toThrow(/shutdown failed/);
    await expect(services.reconcile(["plugin"])).rejects.toThrow(/shutdown failed/);
    expect(factory).toHaveBeenCalledOnce();
    fail = false;
    await services.reconcile(["plugin"]);
    expect(factory).toHaveBeenCalledTimes(2);
    await services.close();
  });
});
