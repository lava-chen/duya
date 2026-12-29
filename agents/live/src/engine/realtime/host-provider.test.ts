import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { RealtimeEvent, RealtimeSession as ProviderSession } from "@duya/ai/realtime";
import { describe, expect, it, vi } from "vitest";
import { HostProviderRealtimeSession } from "./host-provider.js";
import { createHostLiveSessionCoordinator } from "../actor.js";

function providerFixture(tools: boolean, concurrent = false) {
  const queue: RealtimeEvent[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  const send = vi.fn<ProviderSession["send"]>(async () => {});
  const sendToolResponses = vi.fn<NonNullable<ProviderSession["sendToolResponses"]>>(async () => {});
  const close = vi.fn(async () => { done = true; wake?.(); });
  const session: ProviderSession = {
    capabilities: {
      audioInputHz: tools ? 16000 : 24000,
      audioOutputHz: 24000, maxFrameRate: 1, frameMode: tools ? "sampled-video" : "image-item",
      textInput: true, serverInterruption: true, manualInterruption: false, resumption: false, tools,
      ...(concurrent && { toolExecution: "concurrent" as const }),
    },
    send, sendToolResponses, close,
    async *events() {
      while (!done) {
        const event = queue.shift();
        if (event) yield event;
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
  };
  return {
    open: vi.fn(async () => session),
    push(event: RealtimeEvent) { queue.push(event); wake?.(); },
    send, sendToolResponses, close,
  };
}

function connectionFixture() {
  const scope = {
    allowed_app_ids: ["fixture"],
    allowed_regions: [{ x: 0, y: 0, w: 80, h: 80 }],
    allow_unverified_targets: false,
  };
  const invoke = vi.fn(async (_resource: string, action: string, _args: unknown, _options: unknown) => ({
    call_id: "fixture",
    effect_status: "settled",
    output: action === "acquire" ? {
      session_id: "lease",
      owner_actor_id: "actor",
      control_gen: 1,
      expires_at_ms: 123456,
      scope,
      stream_token: "a".repeat(64),
    } : { fixture: "governed result" },
  }));
  const conn = {
    invoke,
    bootstrap: vi.fn(async () => ({ unresolved_effects: [] })),
  } as unknown as HarnessConnection;
  return { scope, invoke, conn };
}

describe("trusted Host realtime provider -> Live coordinator", () => {
  it("returns one governed tool result; duplicate provider ID cannot dispatch another action", async () => {
    const fixture = providerFixture(true);
    const { scope, invoke, conn } = connectionFixture();
    const coordinator = createHostLiveSessionCoordinator({
      conn, mode: "control", scope, host: fixture,
    });
    try {
      await coordinator.start();
      expect(fixture.open).toHaveBeenCalledWith(expect.objectContaining({
        signal: expect.any(AbortSignal),
        tools: expect.arrayContaining([expect.objectContaining({ name: "desktop_click", execution: "blocking", parameters: expect.objectContaining({ type: "object" }) })]),
      }));
      const call = { id: "tool-1", name: "desktop_click", args: { x: 12, y: 24, target_description: "demo button" } };
      fixture.push({ type: "tool-call", calls: [call, call] });
      await vi.waitFor(() => expect(fixture.sendToolResponses).toHaveBeenCalledTimes(1));
      expect(invoke.mock.calls.filter(([, action]) => action === "execute")).toEqual([[
        "/ext/desktop/semantic", "execute",
        expect.objectContaining({
          fence: expect.objectContaining({
            session_id: "lease",
            expected_control_gen: 1,
            expected_display_gen: 1,
            advisory_goal_version: 0,
            model_dispatched_at_us: expect.any(Number),
          }),
          target_point: [12, 24],
        }),
        expect.objectContaining({ sideEffect: true, onTrap: "wait" }),
      ]]);
      expect(fixture.sendToolResponses).toHaveBeenCalledWith([{
        id: "tool-1", name: "desktop_click", response: { ok: true, output: { fixture: "governed result" } },
      }]);
      fixture.push({ type: "tool-call", calls: [{ ...call, id: "bad", args: { target_description: "no coord" } }] });
      await vi.waitFor(() => expect(fixture.close).toHaveBeenCalledTimes(1));
      expect(invoke.mock.calls.filter(([, action]) => action === "execute")).toHaveLength(1);
      expect(invoke.mock.calls.filter(([, action]) => action === "release")).toHaveLength(1);
    } finally { await coordinator.stop(); }
  });

  it("keeps OpenAI-shaped profiles lease-free, sends 24kHz PCM, and refuses unsolicited tools", async () => {
    const fixture = providerFixture(false);
    const { invoke, conn } = connectionFixture();
    const onTextDelta = vi.fn();
    const onInterrupted = vi.fn();
    const coordinator = createHostLiveSessionCoordinator({
      conn, mode: "observe", host: fixture, output: { onTextDelta, onInterrupted },
    });
    try {
      await coordinator.start();
      expect(fixture.open).toHaveBeenCalledWith(expect.not.objectContaining({ tools: expect.anything() }));
      coordinator.sendAudioChunk(Buffer.alloc(1280).toString("base64"));
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(1));
      expect(fixture.send.mock.calls[0]?.[0]).toMatchObject({ type: "audio", pcm16le: Buffer.alloc(1920) });
      fixture.push({ type: "text", text: "Ignored user transcript", source: "input-transcript" });
      fixture.push({ type: "text", text: "visible answer", source: "output-transcript" });
      await vi.waitFor(() => expect(onTextDelta.mock.calls).toEqual([["visible answer"]]));
      fixture.push({ type: "interrupted" });
      await vi.waitFor(() => expect(onInterrupted).toHaveBeenCalledTimes(1));
      expect(fixture.close).not.toHaveBeenCalled();
      fixture.push({ type: "tool-call", calls: [{ id: "tool-1", name: "desktop_click", args: {} }] });
      await vi.waitFor(() => expect(fixture.close).toHaveBeenCalledTimes(1));
      expect(invoke).not.toHaveBeenCalled();
      expect(fixture.sendToolResponses).not.toHaveBeenCalled();
    } finally { await coordinator.stop(); }
  });

  it("forwards cancellation through Live's conservative stop without resolving the pending effect", async () => {
    const fixture = providerFixture(true);
    const { scope, invoke, conn } = connectionFixture();
    const original = invoke.getMockImplementation()!;
    let signal: AbortSignal | undefined;
    invoke.mockImplementation(async (...args) => {
      if (args[1] !== "execute") return original(...args);
      signal = (args[3] as { signal: AbortSignal }).signal;
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () =>
        reject(Object.assign(new Error("uncertain"), { code: "EFFECT_UNKNOWN" })), { once: true }));
    });
    const resolveEffect = vi.fn();
    const coordinator = createHostLiveSessionCoordinator({
      conn: { ...conn, resolveEffect } as unknown as HarnessConnection,
      mode: "control", scope, host: fixture,
    });
    try {
      await coordinator.start();
      fixture.push({ type: "tool-call", calls: [{
        id: "tool-1", name: "desktop_click", args: { x: 12, y: 24, target_description: "demo button" },
      }] });
      await vi.waitFor(() => expect(signal).toBeInstanceOf(AbortSignal));
      fixture.push({ type: "tool-cancel", ids: ["tool-1"] });
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      expect(resolveEffect).not.toHaveBeenCalled();
      expect(coordinator.currentLease).toBeNull();
      await expect(coordinator.start()).rejects.toThrow("review");
    } finally { await coordinator.stop(); }
  });
});

it("maps existing asynchronous response scheduling and refuses blocking-only providers", async () => {
  const fixture = providerFixture(true, true);
  const onToolCall = vi.fn();
  const bridge = new HostProviderRealtimeSession({
    host: fixture, mode: "control", asynchronousTools: true, events: { onToolCall },
  });
  try {
    await bridge.connect();
    expect(fixture.open).toHaveBeenCalledWith(expect.objectContaining({
      tools: expect.arrayContaining([expect.objectContaining({ name: "ink_annotate", execution: "concurrent" })]),
    }));
    fixture.push({ type: "tool-call", calls: [{ id: "call1", name: "ink_annotate", args: {} }] });
    await vi.waitFor(() => expect(onToolCall).toHaveBeenCalledTimes(1));
    bridge.sendToolResponse([{ id: "call1", name: "ink_annotate", response: {}, scheduling: "WHEN_IDLE" }]);
    await vi.waitFor(() => expect(fixture.sendToolResponses).toHaveBeenCalledWith([
      { id: "call1", name: "ink_annotate", response: {}, delivery: "when-idle" },
    ]));
  } finally { await bridge.close(); }
  const blocking = providerFixture(true);
  const blocked = new HostProviderRealtimeSession({ host: blocking, mode: "control", asynchronousTools: true });
  await expect(blocked.connect()).rejects.toThrow("does not support");
  expect(blocking.close).toHaveBeenCalledOnce();
});

it("serializes media and prevents queued writes after stop", async()=>{
  const fixture=providerFixture(false);
  const bridge=new HostProviderRealtimeSession({host:fixture,mode:"observe"});
  const blocked=Promise.withResolvers<void>();
  fixture.send.mockImplementationOnce(()=>blocked.promise);
  await bridge.connect();
  bridge.sendVideoFrame(Buffer.from([255,216,1,255,217]).toString("base64"));
  bridge.sendAudioChunk(Buffer.alloc(1280).toString("base64"));
  bridge.sendText("discard on stop");
  await vi.waitFor(()=>expect(fixture.send).toHaveBeenCalledTimes(1));
  await bridge.close();
  blocked.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  expect(fixture.send).toHaveBeenCalledTimes(1);
});
