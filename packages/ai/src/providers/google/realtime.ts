import { GEMINI_LIVE_WEBSOCKET_ENDPOINT } from "./realtime-endpoint.js";
import type { RealtimeAdapter, RealtimeCapabilities, RealtimeEvent, RealtimeInput, RealtimeSession, RealtimeToolCall, RealtimeToolDeclaration, RealtimeToolResponse, RealtimeUsageObservation } from "../../inference/realtime/protocol.js";


const capabilities: RealtimeCapabilities = Object.freeze({
  audioInputHz: 16000, audioOutputHz: 24000, maxFrameRate: 1, frameMode: "sampled-video",
  textInput: true, serverInterruption: true, manualInterruption: false, resumption: false, tools: false,
});
const MAX_FRAME = 512 * 1024;
const MAX_WIRE = 1024 * 1024;
const MAX_QUEUE = 64;
const MAX_TOOLS = 32;
const MAX_PENDING_CALLS = 64;
const MAX_SEEN_CALLS = 4096;
const MAX_TOOL_BYTES = 32 * 1024;
const toolName = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export const GEMINI_LIVE_MODEL = "gemini-4-live";
const concurrentToolModels = new Set<string>([GEMINI_LIVE_MODEL]);
export const geminiLiveCatalog = {
  kind: "realtime", id: "duya.realtime@1", protocol: "gemini-live", transport: "websocket", audioEncoding: "pcm16le",
  ...capabilities, frameMode: "sampled-video", tools: true, toolExecution: "concurrent",
} as const;
const deliveryWire = { silent: "SILENT", "when-idle": "WHEN_IDLE", interrupt: "INTERRUPT" } as const;
const callId = /^[A-Za-z0-9_.:-]{1,128}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

function jsonBounded(value: unknown): string {
  try {
    const encoded = JSON.stringify(value);
    if (encoded !== undefined && Buffer.byteLength(encoded) <= MAX_TOOL_BYTES) return encoded;
  } catch { /* reject non-serializable payload */ }
  throw new Error("Invalid Gemini Live tool payload");
}

function declarations(input: readonly RealtimeToolDeclaration[] | undefined): RealtimeToolDeclaration[] {
  if (!input) return [];
  if (!Array.isArray(input) || input.length > MAX_TOOLS) throw new Error("Invalid Gemini Live tool declarations");
  const names = new Set<string>();
  const result = input.map((tool: RealtimeToolDeclaration) => {
    if (!tool || typeof tool.name !== "string" || !toolName.test(tool.name) || names.has(tool.name) ||
        !record(tool.parameters) || tool.parameters.type !== "object" ||
        (tool.description !== undefined && (typeof tool.description !== "string" || tool.description.length > 4096)) ||
        ("behavior" in tool || (tool.execution !== undefined && !["blocking", "concurrent"].includes(tool.execution)))) {
      throw new Error("Invalid Gemini Live tool declarations");
    }
    names.add(tool.name);
    const { name, description, parameters, execution } = tool;
    return { name, ...(description !== undefined && { description }), parameters, ...(execution && { execution }) };
  });
  return JSON.parse(jsonBounded(result)) as RealtimeToolDeclaration[];
}

function geminiUsage(raw: unknown): RealtimeUsageObservation | undefined {
  if (!record(raw)) return;
  const counts: Record<string, number> = {};
  for (const [from, to] of [
    ["promptTokenCount", "inputTokens"], ["responseTokenCount", "outputTokens"],
    ["totalTokenCount", "totalTokens"], ["cachedContentTokenCount", "cachedInputTokens"],
    ["thoughtsTokenCount", "reasoningTokens"], ["toolUsePromptTokenCount", "toolPromptTokens"],
  ] as const) {
    const tokens = raw[from];
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0) counts[to] = tokens;
  }
  const breakdown = Object.fromEntries([
    ["promptTokensDetails", "input"], ["responseTokensDetails", "output"],
    ["cacheTokensDetails", "cached-input"], ["toolUsePromptTokensDetails", "tool-prompt"],
  ].flatMap(([from, name]) => {
    const details = raw[from!];
    if (!Array.isArray(details) || details.length > 32) return [];
    const entries = details.flatMap(detail => {
      if (!record(detail) || typeof detail.modality !== "string" || !/^[A-Z][A-Z0-9_]{0,31}$/.test(detail.modality) ||
          typeof detail.tokenCount !== "number" || !Number.isSafeInteger(detail.tokenCount) || detail.tokenCount < 0) return [];
      return [{ modality: detail.modality, tokens: detail.tokenCount }];
    });
    return entries.length ? [[name, entries]] : [];
  }));
  // The wire metadata does not bind a receipt to a stable response ID or a monotonic session total.
  if (!Object.keys(counts).length && !Object.keys(breakdown).length) return;
  return { scope: "unspecified", counts, ...(Object.keys(breakdown).length && { breakdown }) };
}

export interface GeminiLiveOptions {
  apiKey: string;
  /** Trusted host only. Connector receives the credential-bearing URL. Never log it. */
  connect?: (url: string) => WebSocket;
  handshakeTimeoutMs?: number;
}

export function createGeminiLiveAdapter(options: GeminiLiveOptions): RealtimeAdapter {
  return {
    async open({ modelId, instructions, signal, tools }) {
      if (!options.apiKey.trim()) throw new Error("Gemini Live requires a Developer API key");
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(modelId)) throw new Error("Invalid Gemini Live model ID");
      if (instructions !== undefined && Buffer.byteLength(instructions) > 16 * 1024) {
        throw new Error("Invalid Gemini Live instructions size");
      }
      if (signal?.aborted) throw new Error("Gemini Live cancelled");
      const configuredTools = declarations(tools);
      const concurrent = configuredTools.some(tool => tool.execution === "concurrent");
      if (concurrent && !concurrentToolModels.has(modelId)) {
        throw new Error("Concurrent tools are not supported by this Gemini Live model");
      }
      const toolIndex = new Map(configuredTools.map(tool => [tool.name, tool]));
      const pendingCalls = new Map<string, string>();
      const seenCalls = new Set<string>();
      const url = new URL(GEMINI_LIVE_WEBSOCKET_ENDPOINT);
      url.searchParams.set("key", options.apiKey);
      let socket: WebSocket;
      try { socket = (options.connect ?? (address => new WebSocket(address)))(url.href); }
      catch { throw new Error("Could not connect to Gemini Live"); }
      socket.binaryType = "arraybuffer";

      let resolveSetup!: (session: RealtimeSession) => void;
      let rejectSetup!: (error: Error) => void;
      const ready = new Promise<RealtimeSession>((resolve, reject) => { resolveSetup = resolve; rejectSetup = reject; });
      const queue: RealtimeEvent[] = [];
      let notify: (() => void) | undefined;
      let failure: Error | undefined;
      let done = false;
      let configured = false;
      let consumed = false;
      let lastFrameAt = -Infinity;
      const timer = setTimeout(() => finish("Gemini Live setup timed out"), options.handshakeTimeoutMs ?? 10000);
      function finish(reason?: string, drainUsage = false) {
        if (done) return;
        done = true;
        if (drainUsage) {
          for (let i = queue.length - 1; i >= 0; i--) if (queue[i]?.type !== "usage") queue.splice(i, 1);
        } else queue.length = 0;
        pendingCalls.clear();
        seenCalls.clear();
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        socket.removeEventListener("open", opened);
        socket.removeEventListener("message", message);
        socket.removeEventListener("error", errored);
        socket.removeEventListener("close", disconnected);
        try { socket.close(); } catch { /* already disconnected */ }
        if (reason) failure = new Error(reason);
        if (!configured) rejectSetup(failure ?? new Error("Gemini Live closed before setup"));
        notify?.();
      }
      const abort = () => finish("Gemini Live cancelled");
      const errored = () => finish("Gemini Live transport failed");
      const disconnected = () => finish("Gemini Live connection ended", true);
      function sendWire(payload: object) {
        if (done || socket.readyState !== 1) throw new Error("Gemini Live is not connected");
        if (socket.bufferedAmount > MAX_WIRE) throw new Error("Gemini Live send buffer is full");
        try { socket.send(JSON.stringify(payload)); }
        catch { finish("Gemini Live transport failed"); throw new Error("Gemini Live transport failed"); }
      }
      function opened() {
        try {
          sendWire({ setup: {
            model: `models/${modelId}`,
            generationConfig: { responseModalities: ["AUDIO"] },
            inputAudioTranscription: {}, outputAudioTranscription: {},
            ...(configuredTools.length ? { tools: [{ functionDeclarations: configuredTools.map(tool => ({
              name: tool.name, ...(tool.description !== undefined && { description: tool.description }),
              parametersJsonSchema: tool.parameters,
              // Gemini 4 may default to non-blocking; never silently change blocking behavior.
              ...(tool.execution === "concurrent" ? { behavior: "NON_BLOCKING" }
                : concurrentToolModels.has(modelId) ? { behavior: "BLOCKING" } : {}),
            })) }] } : {}),
            ...(instructions ? { systemInstruction: { parts: [{ text: instructions }] } } : {}),
          } });
        } catch { finish("Gemini Live setup send failed"); }
      }
      function push(event: RealtimeEvent) {
        if (done) return;
        if (queue.length >= MAX_QUEUE) { finish("Gemini Live event consumer is too slow"); return; }
        queue.push(event);
        notify?.();
      }
      function message(event: MessageEvent) {
        try {
          const raw = event.data;
          if (typeof raw !== "string" && !(raw instanceof ArrayBuffer)) throw new Error();
          if ((typeof raw === "string" ? raw.length : raw.byteLength) > MAX_WIRE) throw new Error();
          const data = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
          if (!data || typeof data !== "object" || Array.isArray(data) || data.error) throw new Error();
          if (!configured) {
            if (!("setupComplete" in data)) throw new Error();
            configured = true;
            clearTimeout(timer);
            resolveSetup(session);
          }
          const content = data.serverContent;
          if (content?.interrupted === true) {
            // Never deliver already queued audio from the interrupted generation.
            for (let i = queue.length - 1; i >= 0; i--) if (queue[i]?.type === "audio") queue.splice(i, 1);
            push({ type: "interrupted" });
          }
          for (const [entry, source] of [[content?.inputTranscription, "input-transcript"], [content?.outputTranscription, "output-transcript"]] as const) {
            if (typeof entry?.text === "string") push({ type: "text", text: entry.text, source });
          }
          for (const part of content?.modelTurn?.parts ?? []) {
            if (part.thought === true) continue;
            if (typeof part.text === "string") push({ type: "text", text: part.text, source: "model" });
            const inline = part.inlineData;
            if (!content.interrupted && /^audio\/pcm;\s*rate=24000$/i.test(inline?.mimeType ?? "") && typeof inline.data === "string") {
              const audio = Buffer.from(inline.data, "base64");
              if (audio.byteLength % 2 !== 0) throw new Error();
              push({ type: "audio", pcm16le: audio, sampleRate: 24000 });
            }
          }
          const usage = geminiUsage(data.usageMetadata);
          if (usage) push({ type: "usage", usage });
          if (content?.turnComplete === true) push({ type: "turn-end" });
          if (data.toolCall !== undefined) {
            const source = data.toolCall?.functionCalls;
            if (!Array.isArray(source) || !source.length || source.length > MAX_TOOLS) throw new Error();
            const batch = new Set<string>();
            const calls = source.map((raw: unknown): RealtimeToolCall => {
              if (!record(raw) || typeof raw.id !== "string" || !callId.test(raw.id) ||
                  typeof raw.name !== "string" || !toolIndex.has(raw.name) || seenCalls.has(raw.id) ||
                  batch.has(raw.id) || (raw.args !== undefined && !record(raw.args))) throw new Error();
              batch.add(raw.id);
              return { id: raw.id, name: raw.name, args: raw.args ?? {} };
            });
            jsonBounded(calls);
            if (pendingCalls.size + calls.length > MAX_PENDING_CALLS || seenCalls.size + calls.length > MAX_SEEN_CALLS) throw new Error();
            for (const call of calls) {
              seenCalls.add(call.id);
              pendingCalls.set(call.id, call.name);
            }
            push({ type: "tool-call", calls });
          }
          if (data.toolCallCancellation !== undefined) {
            const ids = data.toolCallCancellation?.ids;
            if (!Array.isArray(ids) || ids.length > MAX_PENDING_CALLS ||
                ids.some(id => typeof id !== "string" || !callId.test(id))) throw new Error();
            const cancelled = [...new Set(ids as string[])].filter(id => pendingCalls.delete(id));
            if (cancelled.length) {
              // Do not dispatch a queued call that the server already cancelled.
              for (let i = queue.length - 1; i >= 0; i--) {
                const queued = queue[i];
                if (queued?.type !== "tool-call") continue;
                const calls = queued.calls.filter(call => !cancelled.includes(call.id));
                if (calls.length) queue[i] = { type: "tool-call", calls };
                else queue.splice(i, 1);
              }
              push({ type: "tool-cancel", ids: cancelled });
            }
          }
          if (data.goAway) push({ type: "go-away" });
        } catch { finish("Gemini Live returned an invalid or rejected message"); }
      }
      const session: RealtimeSession = {
        capabilities: configuredTools.length ? Object.freeze({ ...capabilities, tools: true, toolExecution: concurrent ? "concurrent" as const : "blocking" as const }) : capabilities,
        ...(configuredTools.length ? {
          async sendToolResponses(responses: readonly RealtimeToolResponse[]) {
            if (!Array.isArray(responses) || !responses.length || responses.length > MAX_TOOLS) {
              throw new Error("Invalid Gemini Live tool responses");
            }
            const ids = new Set<string>();
            const wire = responses.map((result: RealtimeToolResponse) => {
              if (!result || typeof result.id !== "string" || !callId.test(result.id) ||
                  typeof result.name !== "string" || pendingCalls.get(result.id) !== result.name ||
                  ids.has(result.id) || !record(result.response) ||
                  ("scheduling" in result || (result.delivery !== undefined && (!Object.hasOwn(deliveryWire, result.delivery)
                    || toolIndex.get(result.name)?.execution !== "concurrent")))) {
                throw new Error("Invalid Gemini Live tool response");
              }
              ids.add(result.id);
              return { id: result.id, name: result.name, response: result.response,
                ...(result.delivery ? { scheduling: deliveryWire[result.delivery] } : {}) };
            });
            sendWire({ toolResponse: { functionResponses: JSON.parse(jsonBounded(wire)) } });
            for (const id of ids) pendingCalls.delete(id);
          },
        } : {}),
        async send(input: RealtimeInput) {
          if (input.type === "text") {
            if (!input.text || Buffer.byteLength(input.text) > 16384) throw new Error("Invalid Gemini Live text size");
            sendWire({ realtimeInput: { text: input.text } });
          } else if (input.type === "audio") {
            if (!input.pcm16le.byteLength || input.pcm16le.byteLength > 32000 || input.pcm16le.byteLength % 2 !== 0)
              throw new Error("Invalid Gemini Live PCM16LE chunk");
            sendWire({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: Buffer.from(input.pcm16le).toString("base64") } } });
          } else {
            if (!input.bytes.byteLength || input.bytes.byteLength > MAX_FRAME ||
                !["image/jpeg", "image/png"].includes(input.mimeType)) throw new Error("Invalid Gemini Live frame");
            if (performance.now() - lastFrameAt < 1000) throw new Error("Gemini Live frames must be at most 1 FPS");
            sendWire({ realtimeInput: { video: { mimeType: input.mimeType, data: Buffer.from(input.bytes).toString("base64") } } });
            lastFrameAt = performance.now();
          }
        },
        async *events() {
          if (consumed) throw new Error("Gemini Live events already have a consumer");
          consumed = true;
          try {
            while (!done || queue.length) {
              const event = queue.shift();
              if (event) yield event;
              else await new Promise<void>(resolve => { notify = resolve; });
            }
            if (failure) throw failure;
          } finally { finish(); }
        },
        async close() { finish(); },
      };
      socket.addEventListener("open", opened);
      socket.addEventListener("message", message);
      socket.addEventListener("error", errored);
      socket.addEventListener("close", disconnected);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else if (socket.readyState === 1) opened();
      return ready;
    },
  };
}
