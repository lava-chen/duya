import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { PreemptionEvent } from "../protocol/index.js";
import { AudioCaptureController } from "./audio/index.js";
import { LiveSessionCoordinator } from "./actor.js";
import { matchLocalReflex, routeRealtimeToolCall } from "./decider/index.js";
import {
  GeminiLiveSession,
  type WebSocketLike,
} from "./realtime/gemini-live.js";
import type { RealtimeSessionEvents } from "./realtime/types.js";

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, ev: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }
}

describe("GeminiLiveSession protocol framing & GoAway resumption", () => {
  it("sends setup with contextWindowCompression, NON_BLOCKING tools, scheduling, and resumes on GoAway", async () => {
    const sockets: MockWebSocket[] = [];
    const textChunks: string[] = [];
    const resumedHandles: string[] = [];
    const toolCalls: Array<{ id: string; name: string }> = [];
    let interruptedCount = 0;

    const session = new GeminiLiveSession({
      apiKey: "test-key",
      events: {
        onTextDelta: (t) => textChunks.push(t),
        onSessionResumed: (h) => resumedHandles.push(h),
        onToolCall: (calls) => toolCalls.push(...calls.map((c) => ({ id: c.id, name: c.name }))),
        onInterrupted: () => {
          interruptedCount += 1;
        },
      },
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        queueMicrotask(() => {
          ws.emit("open", {});
          ws.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
        });
        return ws;
      },
    });

    await session.connect();
    expect(sockets).toHaveLength(1);
    const setupFrame = sockets[0]!.sent[0] as {
      setup: {
        generationConfig: { responseModalities: string[]; thinkingConfig: { thinkingBudget: number } };
        contextWindowCompression: Record<string, unknown>;
        tools: Array<{ functionDeclarations: Array<{ name: string; behavior: string }> }>;
      };
    };
    expect(setupFrame.setup.generationConfig.responseModalities).toEqual(["TEXT"]);
    expect(setupFrame.setup.generationConfig.thinkingConfig.thinkingBudget).toBe(0);
    expect(setupFrame.setup.contextWindowCompression).toEqual({ slidingWindow: {} });
    expect(
      setupFrame.setup.tools[0]!.functionDeclarations.every((d) => d.behavior === "NON_BLOCKING"),
    ).toBe(true);

    // Server emits sessionResumptionUpdate + text + toolCall + interrupted.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { newHandle: "resume_tok_123", resumable: true },
        serverContent: {
          modelTurn: { parts: [{ text: "Clicking Save" }] },
          interrupted: true,
        },
        toolCall: {
          functionCalls: [{ id: "tc_1", name: "ink_annotate", args: { text: "Save" } }],
        },
      }),
    });
    expect(resumedHandles).toEqual(["resume_tok_123"]);
    expect(textChunks).toEqual(["Clicking Save"]);
    expect(interruptedCount).toBe(1);
    expect(toolCalls).toEqual([{ id: "tc_1", name: "ink_annotate" }]);

    // Tool response includes scheduling.
    session.sendToolResponse([
      {
        id: "tc_1",
        name: "ink_annotate",
        response: { ok: true },
        scheduling: "SILENT",
      },
    ]);
    const toolRespFrame = sockets[0]!.sent.at(-1) as {
      toolResponse: { functionResponses: Array<{ scheduling: string }> };
    };
    expect(toolRespFrame.toolResponse.functionResponses[0]!.scheduling).toBe("SILENT");

    // GoAway triggers transparent reconnect with saved resumption handle.
    sockets[0]!.emit("message", { data: JSON.stringify({ goAway: { timeLeft: "30s" } }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(sockets).toHaveLength(2);
    const setup2 = sockets[1]!.sent[0] as { setup: { sessionResumption: { handle?: string } } };
    expect(setup2.setup.sessionResumption.handle).toBe("resume_tok_123");
    expect(sockets[0]!.closedWith?.reason).toBe("resumed");

    await session.close();
  });
});

describe("AudioCaptureController & Decider safety routing", () => {
  it("chunks PCM frames in continuous and push_to_talk modes", async () => {
    const stream = new PassThrough();
    const chunks: string[] = [];
    const audio = new AudioCaptureController({
      mode: "push_to_talk",
      chunkBytes: 4,
      inputStream: stream,
      onChunk: (b64) => chunks.push(b64),
    });
    audio.start();

    stream.write(Buffer.from([1, 2, 3, 4]));
    expect(chunks).toHaveLength(0);

    audio.setPushToTalkPressed(true);
    stream.write(Buffer.from([5, 6, 7, 8]));
    expect(chunks).toHaveLength(1);

    audio.setMode("muted");
    stream.write(Buffer.from([9, 10, 11, 12]));
    expect(chunks).toHaveLength(1);
    await audio.stop();
  });

  it("matches local reflexes and forces sensitive actions onto /ext/desktop/sensitive", () => {
    expect(matchLocalReflex("STOP")).toEqual({ kind: "preempt_stop" });
    expect(matchLocalReflex("clear ink")).toEqual({ kind: "clear_ink" });

    const routed = routeRealtimeToolCall({
      call: {
        id: "c1",
        name: "desktop_sensitive_action",
        args: { action_summary: "Submit payment", x: 100, y: 200 },
      },
      fence: { session_id: "s1", expected_control_gen: 1 },
      scope: {
        allowed_app_ids: [],
        allowed_regions: [{ x: 0, y: 0, w: 1920, h: 1080 }],
        allow_unverified_targets: true,
      },
    });
    expect(routed.resource).toBe("/ext/desktop/sensitive");
  });
});

describe("LiveSessionCoordinator conservative recovery", () => {
  it.each(["voice", "physical", "unknown", "startup-unknown"] as const)("locks mutations on %s and does not resolve or retry", async (kind) => {
    let realtimeEvents: RealtimeSessionEvents = {};
    const toolResponses: Array<{ id: string; scheduling?: string; response: Record<string, unknown> }> = [];
    const resolveEffect = vi.fn(async () => ({}) as never);
    let sessionGen = 1;
    let settleLate: ((reply: unknown) => void) | undefined;
    let onPreemptCb: ((ev: PreemptionEvent) => void) | null = null;

    const invoke = vi.fn(
      async (
        resource: string,
        action: string,
        _args: unknown,
        opts?: { signal?: AbortSignal },
      ) => {
        if (resource === "/ext/desktop/session" && action === "acquire") {
          return {
            effect_status: "settled",
            call_id: "c_acq",
            output: {
              session_id: "sess_live_1",
              owner_actor_id: "actor_live",
              control_gen: sessionGen++,
              expires_at_ms: Date.now() + 60_000,
              scope: {
                allowed_app_ids: [],
                allowed_regions: [{ x: 0, y: 0, w: 1920, h: 1080 }],
                allow_unverified_targets: true,
              },
              stream_token: "a".repeat(64),
              perception_socket_path: "/tmp/fake-perception.sock",
            },
          } as never;
        }
        if (resource === "/ext/desktop/observe") {
          return {
            effect_status: "fast_read",
            call_id: "c_obs",
            output: {
              frame_seq: 99,
              captured_at_us: 123456,
              ui_epoch: 1,
              displays: [
                {
                  display_id: "primary",
                  origin_logical_xy: [0, 0],
                  logical_size: [1920, 1080],
                  physical_size: [1920, 1080],
                  scale_factor: 1,
                  primary: true,
                },
              ],
              capabilities: {
                can_capture_screen: true,
                can_read_ui_tree: false,
                can_read_global_cursor: false,
                can_monitor_physical_input: true,
                can_position_overlay: true,
                coordinate_space: "stream_relative",
              },
              frame_diff_hash: 7,
              elements: [],
            },
          } as never;
        }
        if (resource === "/ext/desktop/semantic") {
          // Simulate long-running mutation aborted mid-flight by dual-channel preemption.
          if (kind === "unknown") {
            throw Object.assign(new Error("provider cannot confirm effect"), { code: "EFFECT_UNKNOWN" });
          }
          return new Promise((resolve, reject) => {
            if (kind === "physical") { settleLate = resolve; return; }
            opts?.signal?.addEventListener(
              "abort",
              () => {
                const err = new Error("cancelled_mid_side_effect") as Error & { code?: string };
                err.code = "CANCELLED";
                reject(err);
              },
              { once: true },
            );
          }) as never;
        }
        return { effect_status: "settled", call_id: "c_hud", output: { ok: true } } as never;
      },
    );

    const conn = {
      actorId: "actor_live",
      epoch: 1,
      connectionId: "conn1",
      abortSignal: new AbortController().signal,
      invoke,
      bootstrap: vi.fn(async () => ({ unresolved_effects: kind === "startup-unknown" ? [{ status: "UNKNOWN" }] : [] })),
      resolveEffect,
    } as unknown as HarnessConnection;

    const coordinator = new LiveSessionCoordinator({
      conn,
      createRealtimeSession: (events) => {
        realtimeEvents = events;
        return {
          connect: async () => {},
          sendAudioChunk: () => {},
          sendVideoFrame: () => {},
          sendText: () => {},
          sendToolResponse: (resps) => {
            toolResponses.push(...resps);
          },
          close: async () => {},
        };
      },
      dataChannelFactory: (opts) => {
        onPreemptCb = opts.onPreemption;
        return {
          connect: async () => {},
          captureFrameBundle: async () => {
            throw new Error("unused");
          },
          close: async () => {},
        } as never;
      },
    });

    if (kind === "startup-unknown") {
      await expect(coordinator.start()).rejects.toThrow("Unresolved desktop effects");
      expect(invoke).not.toHaveBeenCalled();
      expect(resolveEffect).not.toHaveBeenCalled();
      return;
    }

    await coordinator.start();
    expect(coordinator.currentLease?.session_id).toBe("sess_live_1");

    const call = { id: "blocked", name: "desktop_click", args: { x: 200, y: 200, target_description: "btn" } };
    realtimeEvents.onToolCall?.([call]);
    const actions = (action: string) => invoke.mock.calls.filter(([, name]) => name === action);
    await vi.waitFor(() => expect(actions("execute")).toHaveLength(1));
    if (kind === "voice") {
      await coordinator.handleVoicePreempt("voice_barge_in");
    } else if (kind === "physical") {
      (onPreemptCb as ((ev: PreemptionEvent) => void) | null)?.({
        abort_gen: 2, reason: "mouse_move", triggered_at_us: 999,
      });
    }
    await vi.waitFor(() => expect(actions("release")).toHaveLength(1));
    expect(actions("execute")[0]?.[3]?.signal?.aborted).toBe(true);
    expect(actions("acquire")).toHaveLength(1);
    expect(coordinator.currentLease).toBeNull();
    settleLate?.({ effect_status: "settled", output: { ok: true } });
    realtimeEvents.onToolCall?.([call, { ...call, id: "new-id" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(actions("execute")).toHaveLength(1);
    expect(resolveEffect).not.toHaveBeenCalled();
    expect(toolResponses.filter((r) => r.id === call.id)).toEqual([{
      id: call.id, name: call.name, scheduling: "INTERRUPT",
      response: { ok: false, status: "desktop_control_locked", reason: expect.stringContaining("Do not retry") },
    }]);
    await expect(coordinator.start()).rejects.toThrow("review");

    await coordinator.stop();
  });
});
