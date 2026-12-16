import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { ModelCatalogResolver } from "../../catalog/resolver.js";
import type { ModelSpec } from "../../core/schema.js";
import {
  Action,
  CapabilityRegistry,
  defineCapability,
  Generation,
  Realtime,
  type ActionSession,
  type Authorization,
  type GenerationOutcome,
  type ProviderRoute,
  type RealtimeInferenceSession,
} from "../../runtime/inference-api.js";

const model = { providerId: "fixture", modelId: "multi-interface" };
const baseRoute = { profileId: "local-fixture", model, accountId: "fixture-account", endpoint: "https://example.invalid/v1", revision: "r1" } as const;
const route: ProviderRoute = { ...baseRoute, capabilityId: "test.echo@1" };
const Echo = defineCapability<{ echo(message: string): Promise<string> }>("test.echo@1");
const authorization = (signal = new AbortController().signal): Authorization => ({ authorize: () => ({ signal }) });

describe("Phase 2 capability boundary", () => {
  it("registers a new Echo interface end to end using the unmodified generic registry", async () => {
    const registry = new CapabilityRegistry();
    registry.register(Echo, route, ({ lease }) => ({
      async echo(message) {
        lease.signal.throwIfAborted();
        if (typeof message !== "string" || message.length > 128) throw new Error("Invalid echo input");
        return message;
      },
    }));
    const echo = await registry.resolve(Echo, route, authorization());
    expectTypeOf(echo.echo).parameter(0).toEqualTypeOf<string>();
    expect(await echo.echo("round trip")).toBe("round trip");
    await expect(echo.echo("x".repeat(129))).rejects.toThrow("Invalid echo input");
  });

  it("refuses token substitution, duplicate bindings, another account/endpoint/revision, and denied grants", async () => {
    const registry = new CapabilityRegistry();
    const create = vi.fn(() => ({ echo: async (message: string) => message }));
    const forged = defineCapability<{ echo(message: number): number }>("test.echo@1");
    registry.register(Echo, route, create);
    expect(() => registry.register(Echo, route, create)).toThrow(/Duplicate/);
    expect(() => registry.register(forged, route, () => ({ echo: n => n }))).toThrow(/Duplicate/);
    await expect(registry.resolve(forged, route, authorization())).rejects.toThrow(/not registered/);
    for (const mismatch of [{ accountId: "other" }, { endpoint: "https://other.invalid/" }, { revision: "r2" }, { capabilityId: "test.other@1" as const }]) {
      await expect(registry.resolve(Echo, { ...route, ...mismatch }, authorization())).rejects.toThrow(/not registered/);
    }
    await expect(registry.resolve(Echo, route, { authorize: () => { throw new Error("denied"); } })).rejects.toThrow("denied");
    expect(create).not.toHaveBeenCalled();
  });

  it("supplies the same host lease to the provider and does not return a service revoked during open", async () => {
    const registry = new CapabilityRegistry();
    const controller = new AbortController();
    const closed = vi.fn();
    registry.register(Echo, route, async ({ lease }) => {
      lease.signal.addEventListener("abort", closed, { once: true });
      controller.abort(new Error("revoked"));
      return { echo: async message => message };
    });
    await expect(registry.resolve(Echo, route, authorization(controller.signal))).rejects.toThrow("revoked");
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("does not infer capability from catalog entry or allow a profile override to advertise a capability", async () => {
    const generation = { id: Generation.id, protocol: "fixture-http" };
    const realtime = { id: Realtime.id, protocol: "fixture-ws" };
    const catalog = new ModelCatalogResolver({ builtinCatalog: [{ ...model, interfaces: [generation, realtime] }] });
    // Model this as deserialized runtime input, not a trusted typed override.
    const poisoned = { interfaces: [{ id: Action.id, protocol: "fixture-injected" }], displayName: "Override" } as Partial<ModelSpec>;
    const resolved = await catalog.resolveModelSpec({
      ...model, profile: { specOverride: poisoned }, specOverride: poisoned,
    }, new Map());
    expect(resolved.interfaces).toEqual([generation, realtime]);
    expect(resolved.displayName).toBe("Override");
    await expect(new CapabilityRegistry().resolve(Realtime, { ...route, capabilityId: Realtime.id }, authorization())).rejects.toThrow(/not registered/);
  });

  it("keeps request cancellation, realtime turn interruption, and episode reset as different lifecycle contracts", async () => {
    const registry = new CapabilityRegistry();
    const cancel = new AbortController();
    const genRoute = { ...baseRoute, capabilityId: Generation.id };
    const liveRoute = { ...baseRoute, capabilityId: Realtime.id };
    const actionRoute = { ...baseRoute, capabilityId: Action.id };
    const cancelled: GenerationOutcome = { type: "cancelled" };
    registry.register(Generation, genRoute, () => ({
      generate: async (_request, options) => { expect(options?.signal?.aborted).toBe(true); return cancelled; },
      async *stream(_request, options) { expect(options?.signal?.aborted).toBe(true); yield cancelled; },
    }));
    // Fixture services expose different controls; none simulates genuine upstream semantics.
    const live = {
      capabilities: { audioInputHz: 16_000, audioOutputHz: 16_000, maxFrameRate: 1, frameMode: "image-item",
        textInput: true, serverInterruption: false, manualInterruption: true, resumption: false, tools: false },
      interrupt: vi.fn(async () => {}), close: vi.fn(async () => {}),
      send: async () => {}, async *events() {}, usage: () => undefined,
    } satisfies RealtimeInferenceSession;
    const action = {
      reset: vi.fn(async () => {}), close: vi.fn(async () => {}),
      submitObservation: async () => {}, async *results() {}, usage: () => undefined,
    } satisfies ActionSession;
    registry.register(Realtime, liveRoute, () => ({ open: async () => live }));
    registry.register(Action, actionRoute, () => ({ open: async () => action }));
    const gen = await registry.resolve(Generation, genRoute, authorization());
    cancel.abort();
    expect(await gen.generate({ messages: [] }, { signal: cancel.signal })).toEqual(cancelled);
    const stream = gen.stream({ messages: [] }, { signal: cancel.signal });
    expect(await stream[Symbol.asyncIterator]().next()).toEqual({ done: false, value: cancelled });
    const rt = await (await registry.resolve(Realtime, liveRoute, authorization())).open({});
    const predict = await (await registry.resolve(Action, actionRoute, authorization())).open({ instructions: "Synthetic fixture" });
    await rt.interrupt?.();
    await predict.reset();
    expect(live.close).not.toHaveBeenCalled();
    expect(action.close).not.toHaveBeenCalled();
    await rt.close();
    await predict.close();
    expect(live.close).toHaveBeenCalledOnce();
    expect(action.close).toHaveBeenCalledOnce();
  });
});
