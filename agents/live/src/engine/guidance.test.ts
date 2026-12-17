import { expect, it, vi } from "vitest";
import { LiveGuidance } from "./guidance.js";
import type { RealtimeSession, RealtimeEvent } from "@duya/ai/realtime";
const frame = (id: number) =>
  ({ type: "frame", bytes: new Uint8Array([id]), mimeType: "image/jpeg" }) as const;
const text = (text: string) => ({ type: "text", text }) as const;
it("keeps media flowing during slow planning and discards obsolete results", async () => {
  const pending = Promise.withResolvers<string>();
  const emit = vi.fn();
  const end = vi.fn();
  const send = vi.fn(async () => {});
  const closed = Promise.withResolvers<void>();
  const rt: RealtimeSession = {
    capabilities: {
      audioInputHz: 16000,
      audioOutputHz: 24000,
      maxFrameRate: 1,
      frameMode: "sampled-video",
      textInput: true,
      serverInterruption: true,
      manualInterruption: false,
      resumption: false,
      tools: false,
    },
    send,
    async *events(): AsyncGenerator<RealtimeEvent> {
      await closed.promise;
    },
    async close() {
      closed.resolve();
    },
  };
  const plan = vi.fn(async (q: string) => (q === "first" ? pending.promise : "latest [[point:60,124]]"));
  const live = new LiveGuidance({ realtime: rt, emit, end, plan });
  await live.send(frame(1));
  await live.send(text("first"));
  await live.send(frame(2));
  await live.send({ type: "audio", pcm16le: new Uint8Array(256) });
  await live.send(text("second"));
  pending.resolve("late [[point:1,2]]");
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(5);
  expect(emit.mock.calls.map((c) => c[0])).toEqual([
    { type: "point", x: 60, y: 124 },
    { type: "text", source: "planner", text: "latest" },
  ]);
  live.close();
  await expect(live.send(frame(3))).rejects.toThrow();
  expect(end).not.toHaveBeenCalled();
});
it.each(["interrupt", "close"] as const)("drops a late answer after %s", async (action) => {
  const pending = Promise.withResolvers<string>();
  const emit = vi.fn();
  const live = new LiveGuidance({ emit, end: vi.fn(), plan: async () => pending.promise });
  await live.send(text("test"));
  live[action]();
  pending.resolve("late");
  await new Promise((resolve) => setImmediate(resolve));
  expect(emit.mock.calls.map((c) => c[0].type)).toEqual(action === "interrupt" ? ["interrupted"] : []);
});
it("suppresses a marker on changed imagery and validates preview coordinates", async () => {
  const pending = Promise.withResolvers<string>();
  const emit = vi.fn();
  const live = new LiveGuidance({
    emit,
    end: vi.fn(),
    plan: async (q) => (q === "first" ? pending.promise : "offscreen [[point:2000,0]]"),
  });
  await live.send(frame(1));
  await live.send(text("first"));
  await live.send(frame(2));
  pending.resolve("old frame [[point:1,1]]");
  await new Promise((resolve) => setImmediate(resolve));
  await live.send(text("second"));
  await new Promise((resolve) => setImmediate(resolve));
  expect(emit.mock.calls.map((c) => c[0].type)).toEqual(["text", "turn-end", "text", "turn-end"]);
  live.close();
});
