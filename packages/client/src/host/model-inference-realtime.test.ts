import { describe, expect, it, vi } from "vitest";
import type { ModelProfile, ModelRuntime } from "@duya/ai";
import {
  CapabilityRegistry, Decision, Realtime, type Authorization, type CapabilityToken, type DecisionResult,
  type ProviderRoute, type UsageCheckpoint,
} from "@duya/ai/inference";
import type { RealtimeEvent, RealtimeSession } from "@duya/ai/realtime";
import { createInferenceCallerBoundary, type InferenceCaller } from "./model-inference-caller.js";
import { inferenceGrant, TrustedInferenceHost } from "./model-inference-host.js";
import {
  decideForCaller, firstPartyInferenceEndpoint, openRealtimeForCaller, registerHostDecision, registerHostRealtime,
} from "./model-inference-realtime.js";

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { resolve, promise };
}

const model = (providerId: string, modelId: string): ModelProfile => ({
  id: "reviewed", accountId: "account", providerId, modelId,
});

function routeFor(profile: ModelProfile, capabilityId: ProviderRoute["capabilityId"]): ProviderRoute {
  return {
    profileId: profile.id, accountId: profile.accountId,
    model: { providerId: profile.providerId, modelId: profile.modelId },
    endpoint: firstPartyInferenceEndpoint(capabilityId, profile), revision: "1", capabilityId,
  };
}

function nativeFixture(tools = false) {
  const next = pending<IteratorResult<RealtimeEvent>>();
  const read = vi.fn(() => next.promise);
  const write = pending<void>();
  const send = vi.fn(() => write.promise);
  const sendToolResponses = vi.fn(async () => {});
  const close = vi.fn(async () => {}); // deliberately does not resolve the pending read/write
  const raw: RealtimeSession = {
    capabilities: {
      audioInputHz: 16_000, audioOutputHz: 24_000, maxFrameRate: 1, frameMode: "sampled-video",
      textInput: true, tools, serverInterruption: false, manualInterruption: false, resumption: false,
    },
    send, sendToolResponses, close,
    events() {
      return { [Symbol.asyncIterator]: () => ({ next: read }) };
    },
  };
  return { next, read, write, send, close, sendToolResponses, raw };
}

function hostFixture(route: ProviderRoute, native: Partial<ModelRuntime>) {
  const registry = new CapabilityRegistry();
  const checkpoints: UsageCheckpoint[] = [];
  const runtime = {
    ...native,
    async capability<Service>(token: CapabilityToken<Service>, route: ProviderRoute, authorization: Authorization) {
      return registry.resolve(token, route, authorization);
    },
  } as ModelRuntime;
  let grant = {
    ...inferenceGrant(route), grant_id: "grant", actor_id: "actor", expires_at_ms: null,
    revoked_at_ms: null as number | null, policy: "allow", constraints: {},
  };
  const kernel = {
    onClose: () => () => {},
    actors: { get: async () => ({ actor: { status: "ACTIVE" } }) },
    resources: {
      grants: async () => ({ grants: [grant] }),
      revoke: async () => { grant = { ...grant, revoked_at_ms: Date.now() }; return { revoked: true }; },
    },
    journal: { watch: async () => ({ unwatch: async () => {} }) },
  } as unknown as ConstructorParameters<typeof TrustedInferenceHost>[0];
  const host = new TrustedInferenceHost(kernel, runtime, 50, 500, {
    record(checkpoint) { checkpoints.push(checkpoint); },
  });
  const boundary = createInferenceCallerBoundary(host);
  const requester = { actorId: "actor", grantId: "grant" };
  const caller = boundary.bind(requester, route);
  return { registry, runtime, host, boundary, caller, requester, checkpoints };
}

describe("trusted Host first-party realtime and decisions", () => {
  it.each([
    ["openai", "gpt-realtime-2.1", "https://api.openai.com/v1/realtime"],
    ["google", "gemini-4-live", "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"],
  ])("pins %s transport and rejects wrong routes or a forged caller", async (provider, id, endpoint) => {
    const profile = model(provider, id);
    const route = routeFor(profile, Realtime.id);
    const transport = nativeFixture();
    const open = vi.fn(async () => transport.raw);
    const f = hostFixture(route, { openRealtimeSession: open, supportsRealtimeProfile: () => true });
    try {
      expect(route.endpoint).toBe(endpoint);
      expect(() => registerHostRealtime(f.registry, f.runtime, { ...route, endpoint: "https://example.com/" }, profile)).toThrow("reviewed route");
      expect(() => registerHostRealtime(f.registry, f.runtime, route, { ...profile, baseUrlOverride: route.endpoint })).toThrow("reviewed route");
      expect(() => registerHostRealtime(f.registry, f.runtime, { ...route, accountId: "replacement" }, profile)).toThrow("reviewed route");
      registerHostRealtime(f.registry, f.runtime, route, profile);
      await expect(openRealtimeForCaller(f.boundary, {} as InferenceCaller, {})).rejects.toThrow("Unrecognized");
      expect(open).not.toHaveBeenCalled();
      const session = await openRealtimeForCaller(f.boundary, f.caller, { instructions: "Synthetic" });
      expect(open).toHaveBeenCalledWith(profile, expect.objectContaining({ instructions: "Synthetic", signal: expect.any(AbortSignal) }));
      expect(session.usage()).toMatchObject({ status: "partial", measurements: [] });
      await session.close();
      await vi.waitFor(() => expect(transport.close).toHaveBeenCalledOnce());
      expect(f.checkpoints.at(-1)).toMatchObject({ status: "incomplete", measurements: [] });
    } finally { f.host.close(); }
  });

  it("uses a single bounded send/receive, fences both in-flight directions on revoke, ignores late raw completions", async () => {
    const profile = model("google", "gemini-4-live");
    const route = routeFor(profile, Realtime.id);
    const transport = nativeFixture();
    const f = hostFixture(route, { openRealtimeSession: async () => transport.raw, supportsRealtimeProfile: () => true });
    try {
      registerHostRealtime(f.registry, f.runtime, route, profile);
      const session = await openRealtimeForCaller(f.boundary, f.caller, {});
      const audio = Uint8Array.from([1, 2]);
      const sending = session.send({ type: "audio", pcm16le: audio });
      const failedSend = expect(sending).rejects.toThrow();
      audio[0] = 9;
      await expect(session.send({ type: "text", text: "while busy" })).rejects.toThrow("backpressure");
      expect(transport.send).toHaveBeenCalledWith({ type: "audio", pcm16le: Uint8Array.from([1, 2]) });
      const reader = session.events()[Symbol.asyncIterator]();
      const receiving = reader.next();
      await expect(reader.next()).rejects.toThrow("receive");
      await f.host.revoke(f.requester);
      await failedSend;
      await expect(receiving).resolves.toEqual({ done: true, value: undefined });
      transport.write.resolve();
      transport.next.resolve({ done: false, value: { type: "text", source: "model", text: "late" } });
      await expect(reader.next()).resolves.toEqual({ done: true, value: undefined });
      await expect(session.send({ type: "text", text: "after revoke" })).rejects.toThrow();
      await expect(openRealtimeForCaller(f.boundary, f.caller, {})).rejects.toThrow();
      expect(transport.close).toHaveBeenCalledOnce();
      expect(f.checkpoints.at(-1)).toMatchObject({ status: "incomplete", measurements: [] });
    } finally { f.host.close(); }
  });

  it("closes a raw session returned after caller abort during open", async () => {
    const profile = model("openai", "gpt-realtime-2.1");
    const route = routeFor(profile, Realtime.id);
    const transport = nativeFixture();
    const late = pending<RealtimeSession>();
    const open = vi.fn(() => late.promise);
    const f = hostFixture(route, { openRealtimeSession: open, supportsRealtimeProfile: () => true });
    try {
      registerHostRealtime(f.registry, f.runtime, route, profile);
      const operation = openRealtimeForCaller(f.boundary, f.caller, {});
      const denied = expect(operation).rejects.toThrow();
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      f.boundary.unbind(f.caller);
      await denied;
      late.resolve(transport.raw);
      await vi.waitFor(() => expect(transport.close).toHaveBeenCalledOnce());
      expect(transport.send).not.toHaveBeenCalled();
    } finally { f.host.close(); }
  });

  it("blocks unreviewed tool sets; allows a registered schema explicitly and no arbitrary state", async () => {
    const profile = model("google", "gemini-4-live");
    const route = routeFor(profile, Realtime.id);
    const transport = nativeFixture(true);
    const open = vi.fn(async () => transport.raw);
    const f = hostFixture(route, { openRealtimeSession: open, supportsRealtimeProfile: () => true });
    try {
      const approved = [{ name: "fixture", parameters: { type: "object" } }];
      registerHostRealtime(f.registry, f.runtime, route, profile, approved);
      await expect(openRealtimeForCaller(f.boundary, f.caller, { tools: [{ ...approved[0]!, name: "other" }] })).rejects.toThrow("tools");
      expect(open).not.toHaveBeenCalled();
      const session = await openRealtimeForCaller(f.boundary, f.caller, { tools: approved });
      expect(open).toHaveBeenCalledWith(profile, expect.objectContaining({ tools: approved }));
      await session.sendToolResponses?.([{ id: "demo", name: "fixture", response: { ok: true } }]);
      expect(transport.sendToolResponses).toHaveBeenCalledOnce();
      await session.close();
    } finally { f.host.close(); }
  });

  it("journals only unique OpenAI response counters and never settles from response receipts", async () => {
    const profile = model("openai", "gpt-realtime-2.1");
    const route = routeFor(profile, Realtime.id);
    const transport = nativeFixture();
    const f = hostFixture(route, {
      supportsRealtimeProfile: () => true,
      openRealtimeSession: async () => ({
        ...transport.raw,
        async *events() {
          yield { type: "usage", usage: { scope: "response", responseId: "r1", counts: { inputTokens: 4, outputTokens: 2 } } };
          yield { type: "usage", usage: { scope: "response", responseId: "r1", counts: { inputTokens: 90 } } };
          yield { type: "usage", usage: { scope: "response", responseId: "r2", status: "cancelled", counts: { inputTokens: 3 } } };
          yield { type: "turn-end" };
        },
      }),
    });
    try {
      registerHostRealtime(f.registry, f.runtime, route, profile);
      const session = await openRealtimeForCaller(f.boundary, f.caller, {});
      const received = [];
      for await (const item of session.events()) received.push(item);
      expect(received.map((item) => item.type)).toEqual(["usage", "usage", "usage", "turn-end"]);
      expect(f.checkpoints.map((checkpoint) => checkpoint.status))
        .toEqual(["partial", "partial", "partial", "incomplete"]);
      expect(session.usage()).toMatchObject({
        status: "incomplete",
        measurements: [
          { unit: "tokens", source: "provider", dimension: "reported.input", value: 7 },
          { unit: "tokens", source: "provider", dimension: "reported.output", value: 2 },
        ],
      });
    } finally { f.host.close(); }
  });

  it("forwards Gemini raw measurements without inventing a session aggregate", async () => {
    const profile = model("google", "gemini-4-live");
    const route = routeFor(profile, Realtime.id);
    const transport = nativeFixture();
    const f = hostFixture(route, {
      supportsRealtimeProfile: () => true,
      openRealtimeSession: async () => ({
        ...transport.raw,
        async *events() {
          yield { type: "usage", usage: { scope: "unspecified", counts: { inputTokens: 4 } } };
          yield { type: "usage", usage: { scope: "unspecified", counts: { inputTokens: 4 } } };
        },
      }),
    });
    try {
      registerHostRealtime(f.registry, f.runtime, route, profile);
      const session = await openRealtimeForCaller(f.boundary, f.caller, {});
      const received = [];
      for await (const item of session.events()) received.push(item);
      expect(received).toHaveLength(2);
      expect(session.usage()).toMatchObject({ status: "incomplete", measurements: [] });
      expect(f.checkpoints.map((checkpoint) => checkpoint.status)).toEqual(["partial", "incomplete"]);
    } finally { f.host.close(); }
  });

  const request = {
    input: "Synthetic fixture",
    question: { name: "kind", instructions: "Choose a label", choices: [{ value: "x" }, { value: "y" }] },
  };
  it.each([
    ["refused", "complete"],
    ["invalid_response", "incomplete"],
  ] as const)("reports only local latency and marks %s response %s", async (reason, status) => {
    const profile = model("openai", "gpt-6-luna");
    const route = routeFor(profile, Decision.id);
    const decide = vi.fn(async (): Promise<DecisionResult> => ({ type: "unknown", reason }));
    const f = hostFixture(route, { decide });
    try {
      registerHostDecision(f.registry, f.runtime, route, profile);
      await expect(decideForCaller(f.boundary, f.caller, request)).resolves.toEqual({ type: "unknown", reason });
      expect(decide).toHaveBeenCalledWith(profile, request, { signal: expect.any(AbortSignal) });
      expect(f.checkpoints.at(-1)).toMatchObject({
        status,
        measurements: [{ unit: "milliseconds", source: "local_observation", dimension: "wall" }],
      });
    } finally { f.host.close(); }
  });
});
