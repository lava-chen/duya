import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { JsonValue } from "@duya-ai/protocol";
import type { GenerationOutcome, GenerationRequest } from "@duya/ai/inference";
import type {
  RealtimeEvent, RealtimeInput, RealtimeSession, RealtimeToolResponse,
} from "@duya/ai/realtime";
import { z } from "zod";
import type { LiveRealtimeHostPort } from "./host-provider.js";

const routePattern = /^\/ext\/model-inference\/[0-9a-f]{64}$/;
const ACTION = "open_model_inference";
const MAX_RPC_BYTES = 512 * 1024;
const object = z.record(z.string(), z.unknown());
const id = z.string().min(1).max(256);
const pcmBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const optionalCount = z.number().int().nonnegative().optional();
const usageFields = {
  counts: z.object({
    inputTokens: optionalCount, outputTokens: optionalCount, totalTokens: optionalCount,
    cachedInputTokens: optionalCount, reasoningTokens: optionalCount, toolPromptTokens: optionalCount,
  }),
  breakdown: z.partialRecord(z.enum(["input", "output", "cached-input", "tool-prompt"]),
    z.array(z.object({ modality: z.string().max(128), tokens: z.number().int().nonnegative() })).max(64)).optional(),
};

const capabilitySchema = z.object({
  audioInputHz: z.number().int().min(0).max(192_000),
  audioOutputHz: z.number().int().min(0).max(192_000),
  maxFrameRate: z.number().min(0).max(240),
  frameMode: z.enum(["sampled-video", "image-item"]),
  textInput: z.boolean(), serverInterruption: z.boolean(), manualInterruption: z.boolean(),
  resumption: z.boolean(), tools: z.boolean(),
  toolExecution: z.enum(["blocking", "concurrent"]).optional(),
});
const openReply = z.object({ session_id: id, capabilities: capabilitySchema });
const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("audio"), pcm16le: z.string().max(262_144).regex(pcmBase64),
    sampleRate: z.number().int().positive().max(192_000) }),
  z.object({ type: z.literal("text"), text: z.string().max(65_536),
    source: z.enum(["input-transcript", "output-transcript", "model"]) }),
  z.object({ type: z.literal("tool-call"), calls: z.array(
    z.object({ id, name: id, args: object })).max(32) }),
  z.object({ type: z.literal("tool-cancel"), ids: z.array(id).max(64) }),
  z.object({ type: z.literal("turn-end") }),
  z.object({ type: z.literal("interrupted") }),
  z.object({ type: z.literal("go-away") }),
  z.object({ type: z.literal("usage"), usage: z.discriminatedUnion("scope", [
    z.object({ scope: z.literal("response"), responseId: id,
      status: z.enum(["completed", "cancelled", "failed", "incomplete"]).optional(), ...usageFields }),
    z.object({ scope: z.literal("unspecified"), ...usageFields }),
  ]) }),
]);
const readReply = z.object({ done: z.boolean(), event: eventSchema.optional() });
const ack = z.object({ ok: z.literal(true) });

/** The caller sends no identity/credentials. Kernel authorizes its authenticated actor and route. */
export type LiveModelKernelConnection = Pick<HarnessConnection, "invoke">;

function modelInvoke(conn: LiveModelKernelConnection, resource: string) {
  if (!routePattern.test(resource)) throw new Error("Live requires a reviewed model resource");
  return async (packet: object, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const serialized = JSON.stringify(packet);
    if (Buffer.byteLength(serialized) > MAX_RPC_BYTES) throw new Error("Live model request exceeds its size limit");
    const reply = await conn.invoke(resource, ACTION, JSON.parse(serialized) as JsonValue, {
      idempotencyKey: randomUUID(), sideEffect: false, signal,
    });
    return reply.output;
  };
}

function wireInput(input: RealtimeInput) {
  if (input.type === "text") {
    if (Buffer.byteLength(input.text) > 16_384) throw new Error("Live model text exceeds its size limit");
    return { type: input.type, text: input.text };
  }
  if (input.type === "audio") {
    if (input.pcm16le.byteLength > 48_000 || input.pcm16le.byteLength % 2) throw new Error("Invalid Live model audio");
    return { type: input.type, pcm16le: Buffer.from(input.pcm16le).toString("base64") };
  }
  if (input.bytes.byteLength > 256 * 1024) throw new Error("Live model frame exceeds its size limit");
  return { type: input.type, bytes: Buffer.from(input.bytes).toString("base64"), mimeType: input.mimeType };
}

/** Open a provider only through the reviewed per-Capability Kernel resource. No provider fallback or replay. */
export function createKernelRealtimePort(conn: LiveModelKernelConnection, resource: string): LiveRealtimeHostPort {
  const invoke = modelInvoke(conn, resource);
  return {
    maxFrameBytes: 256 * 1024,
    async open(options) {
      const reply = openReply.parse(await invoke({ op: "open", instructions: options.instructions, tools: options.tools }, options.signal));
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      const session_id = reply.session_id;
      let reading = false;
      let closing: Promise<void> | undefined;
      let writing = false;

      const close = (): Promise<void> => {
        if (closing) return closing;
        signal.removeEventListener("abort", onAbort);
        controller.abort();
        closing = invoke({ op: "close", session_id }, AbortSignal.timeout(2_000))
          .then(output => { ack.parse(output); });
        return closing;
      };
      function onAbort() { void close().catch(() => {}); }
      async function write(packet: object) {
        signal.throwIfAborted();
        if (writing) throw new Error("Live model send is still in flight");
        writing = true;
        try {
          const output = await invoke({ ...packet, session_id }, signal);
          signal.throwIfAborted();
          ack.parse(output);
        }
        finally { writing = false; }
      }

      const session: RealtimeSession = {
        capabilities: Object.freeze(reply.capabilities),
        send: async input => write({ op: "send", input: wireInput(input) }),
        ...(reply.capabilities.tools && {
          sendToolResponses: (responses: readonly RealtimeToolResponse[]) => write({ op: "tool_responses", responses }),
        }),
        events: async function* (): AsyncGenerator<RealtimeEvent> {
          if (reading) throw new Error("Only one Live model event reader is permitted");
          reading = true;
          try {
            while (!signal.aborted) {
              const result = readReply.parse(await invoke({ op: "read", session_id }, signal));
              signal.throwIfAborted();
              if (result.done) return;
              if (!result.event) { await delay(20, undefined, { signal }); continue; }
              const e = result.event;
              yield e.type === "audio" ? { ...e, pcm16le: Buffer.from(e.pcm16le, "base64") } : e;
            }
          } catch (error) {
            if (!signal.aborted) throw error;
          } finally { await close().catch(() => {}); }
        },
        close,
      };
      if (signal.aborted) {
        await close().catch(() => {});
        signal.throwIfAborted();
      }
      signal.addEventListener("abort", onAbort, { once: true });
      return session;
    },
  };
}

export function createKernelGenerationPort(conn: LiveModelKernelConnection, resource: string) {
  const invoke = modelInvoke(conn, resource);
  return {
    async generate(request: GenerationRequest, signal?: AbortSignal): Promise<GenerationOutcome> {
      const payload = await invoke({ op: "generate", request }, signal);
      signal?.throwIfAborted();
      if (!payload || typeof payload !== "object" ||
          !("type" in payload) || (payload.type !== "result" && payload.type !== "cancelled") ||
          (payload.type === "result" && (!("result" in payload) || !object.safeParse(payload.result).success))) {
        throw new Error("Invalid Live Generation reply");
      }
      return payload as unknown as GenerationOutcome;
    },
  };
}
