import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@duya-ai/protocol";
import { createKernelGenerationPort, createKernelRealtimePort, type LiveModelKernelConnection } from "./kernel-model.js";

const resource = "/ext/model-inference/" + "a".repeat(64);
const capabilities = {
  audioInputHz: 16_000, audioOutputHz: 24_000, maxFrameRate: 1, frameMode: "sampled-video",
  textInput: true, serverInterruption: false, manualInterruption: false, resumption: false, tools: false,
};
function fixture(result: (value: Record<string, unknown>) => unknown | Promise<unknown>) {
  const invoke = vi.fn(async (_route: string, _action: string, value: JsonValue, _options?: unknown) => ({
    output: await result(value as Record<string, unknown>),
  }));
  return { invoke, conn: { invoke } as unknown as LiveModelKernelConnection };
}

describe("Live Kernel model port", () => {
  it("uses the bound resource and only sends protocol arguments", async () => {
    let pending = 0;
    const { invoke, conn } = fixture((packet) => {
      if (packet.op === "open") return { session_id: "fixture", capabilities };
      if (packet.op === "read") return pending++ ? { done: true } :
        { done: false, event: { type: "audio", sampleRate: 24000, pcm16le: "AAE=" } };
      return { ok: true };
    });
    const session = await createKernelRealtimePort(conn, resource).open({ instructions: "Observe fixture" });
    expect(session.sendToolResponses).toBeUndefined();
    await session.send({ type: "audio", pcm16le: new Uint8Array([0, 1]) });
    const events = [];
    for await (const e of session.events()) events.push(e);
    expect(events).toEqual([{ type: "audio", sampleRate: 24000, pcm16le: Buffer.from([0, 1]) }]);
    expect(invoke.mock.calls.map(([r, action, p]) => [r, action, p])).toEqual([
      [resource, "open_model_inference", { op: "open", instructions: "Observe fixture" }],
      [resource, "open_model_inference", { op: "send", input: { type: "audio", pcm16le: "AAE=" }, session_id: "fixture" }],
      [resource, "open_model_inference", { op: "read", session_id: "fixture" }],
      [resource, "open_model_inference", { op: "read", session_id: "fixture" }],
      [resource, "open_model_inference", { op: "close", session_id: "fixture" }],
    ]);
  });

  it("closes once if cancellation races the opening reply", async () => {
    const controller = new AbortController();
    const { invoke, conn } = fixture(packet => {
      if (packet.op === "open") {
        controller.abort();
        return { session_id: "fixture", capabilities };
      }
      return { ok: true };
    });
    await expect(createKernelRealtimePort(conn, resource).open({ signal: controller.signal })).rejects.toThrow();
    expect(invoke.mock.calls.map(c => c[2])).toEqual([{ op: "open" }, { op: "close", session_id: "fixture" }]);
  });

  it("rejects a nonreviewed resource and returns a typed Generation result with no fallback", async () => {
    const result = { type: "result", result: { content: [], stopReason: "end_turn" } };
    const { invoke, conn } = fixture(() => result);
    expect(() => createKernelGenerationPort(conn, "/models/anything")).toThrow("reviewed");
    await expect(createKernelGenerationPort(conn, resource).generate({ messages: [] })).resolves.toEqual(result);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
