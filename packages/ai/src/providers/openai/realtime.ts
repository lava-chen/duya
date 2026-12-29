import { OPENAI_REALTIME_WEBSOCKET_ENDPOINT } from "./realtime-endpoint.js";
import type { RealtimeAdapter, RealtimeCapabilities, RealtimeEvent, RealtimeInput, RealtimeSession, RealtimeUsageObservation } from "../../inference/realtime/protocol.js";


const capabilities: RealtimeCapabilities = Object.freeze({
  audioInputHz: 24000, audioOutputHz: 24000, maxFrameRate: 1, frameMode: "image-item",
  textInput: true, serverInterruption: false, manualInterruption: false, resumption: false, tools: false,
});
export const OPENAI_REALTIME_MODEL = "gpt-realtime-2.1";
export const openAIRealtimeCatalog = {
  kind: "realtime", id: "duya.realtime@1", protocol: "openai-realtime",
  transport: "websocket", audioEncoding: "pcm16le", ...capabilities, frameMode: "image-item",
} as const;
const MAX_FRAME = 512 * 1024;
const MAX_WIRE = 1024 * 1024;
const MAX_QUEUE = 64;

function providerRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

function responseUsage(response: Record<string, unknown>, responseId: string): RealtimeUsageObservation | undefined {
  const reported = providerRecord(response.usage);
  if (!reported) return;
  const input = providerRecord(reported.input_token_details);
  const output = providerRecord(reported.output_token_details);
  const counts: Record<string, number> = {};
  for (const [name, value] of [
    ["inputTokens", reported.input_tokens], ["outputTokens", reported.output_tokens],
    ["totalTokens", reported.total_tokens], ["cachedInputTokens", input?.cached_tokens],
  ] as const) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) counts[name] = value;
  }
  const breakdown = Object.fromEntries([
    ["input", input], ["output", output], ["cached-input", providerRecord(input?.cached_tokens_details)],
  ].flatMap(([name, raw]) => {
    const detail = providerRecord(raw);
    if (!detail) return [];
    const entries = ["text", "audio", "image"].flatMap(modality => {
      const tokens = detail[modality + "_tokens"];
      return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0
        ? [{ modality, tokens }] : [];
    });
    return entries.length ? [[name, entries]] : [];
  }));
  if (!Object.keys(counts).length && !Object.keys(breakdown).length) return;
  const status = response.status;
  const knownStatus = status === "completed" || status === "cancelled" || status === "failed" || status === "incomplete";
  return { scope: "response", responseId, counts, ...(knownStatus && { status }),
    ...(Object.keys(breakdown).length && { breakdown }) };
}

export interface OpenAIRealtimeOptions {
  apiKey: string;
  /** Trusted host only. Connector receives authorization headers. Never log them. */
  connect?: (url: string, headers: Readonly<Record<string, string>>) => WebSocket;
  handshakeTimeoutMs?: number;
}

export function createOpenAIRealtimeAdapter(options: OpenAIRealtimeOptions): RealtimeAdapter {
  return {
    async open({ modelId, instructions, signal, tools }) {
      if (tools?.length) throw new Error("OpenAI Realtime tools are not enabled by this adapter");
      if (!options.apiKey.trim()) throw new Error("OpenAI Realtime requires an API key");
      if (modelId !== "gpt-realtime-2.1") throw new Error("Unsupported OpenAI Realtime model");
      if (instructions !== undefined && Buffer.byteLength(instructions) > 16 * 1024) {
        throw new Error("Invalid OpenAI Realtime instructions size");
      }
      if (signal?.aborted) throw new Error("OpenAI Realtime cancelled");
      const url = new URL(OPENAI_REALTIME_WEBSOCKET_ENDPOINT);
      url.searchParams.set("model", modelId);
      let socket: WebSocket;
      try { const connect = options.connect ?? ((address, headers) => {
          // Node's undici WebSocket accepts headers; this entry point is trusted-host only.
          if (!process.versions?.node) throw new Error();
          const NodeWebSocket = WebSocket as unknown as new (url: string, options: { headers: Readonly<Record<string, string>> }) => WebSocket;
          return new NodeWebSocket(address, { headers });
        });
        socket = connect(url.href, { Authorization: `Bearer ${options.apiKey}` }); }
      catch { throw new Error("Could not connect to OpenAI Realtime"); }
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
      let responseActive = false;
      const finishedResponses = new Set<string>();
      const observedUsage = new Set<string>();
      let lastFrameAt = -Infinity;
      const timer = setTimeout(() => finish("OpenAI Realtime setup timed out"), options.handshakeTimeoutMs ?? 10000);
      function finish(reason?: string, drainUsage = false) {
        if (done) return;
        done = true;
        if (drainUsage) {
          for (let i = queue.length - 1; i >= 0; i--) if (queue[i]?.type !== "usage") queue.splice(i, 1);
        } else queue.length = 0;
        finishedResponses.clear();
        observedUsage.clear();
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        socket.removeEventListener("open", opened);
        socket.removeEventListener("message", message);
        socket.removeEventListener("error", errored);
        socket.removeEventListener("close", disconnected);
        try { socket.close(); } catch { /* already disconnected */ }
        if (reason) failure = new Error(reason);
        if (!configured) rejectSetup(failure ?? new Error("OpenAI Realtime closed before setup"));
        notify?.();
      }
      const abort = () => finish("OpenAI Realtime cancelled");
      const errored = () => finish("OpenAI Realtime transport failed");
      const disconnected = () => finish("OpenAI Realtime connection ended", true);
      function sendWire(payload: object) {
        if (done || socket.readyState !== 1) throw new Error("OpenAI Realtime is not connected");
        if (socket.bufferedAmount > MAX_WIRE) throw new Error("OpenAI Realtime send buffer is full");
        try { socket.send(JSON.stringify(payload)); }
        catch { finish("OpenAI Realtime transport failed"); throw new Error("OpenAI Realtime transport failed"); }
      }
      function opened() {
        try {
          const format = { type: "audio/pcm", rate: 24000 };
          sendWire({ type: "session.update", session: {
            type: "realtime", output_modalities: ["audio"], tools: [],
            audio: {
              input: { format, turn_detection: { type: "server_vad", create_response: true, interrupt_response: false } },
              output: { format },
            },
            ...(instructions ? { instructions } : {}),
          } });
        } catch { finish("OpenAI Realtime setup send failed"); }
      }
      function push(event: RealtimeEvent) {
        if (done) return;
        if (queue.length >= MAX_QUEUE) { finish("OpenAI Realtime event consumer is too slow"); return; }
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
            if (data.type === "session.created") return;
            if (data.type !== "session.updated") throw new Error();
            configured = true;
            clearTimeout(timer);
            resolveSetup(session);
            return;
          }
          if (data.type === "response.created") {
            responseActive = true;
          } else if (data.type === "response.output_audio.delta") {
            if (typeof data.delta !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.delta)) throw new Error();
            const audio = Buffer.from(data.delta, "base64");
            if (!audio.byteLength || audio.byteLength % 2) throw new Error();
            push({ type: "audio", pcm16le: audio, sampleRate: 24000 });
          } else if (data.type === "response.output_audio_transcript.delta" && typeof data.delta === "string") {
            push({ type: "text", text: data.delta, source: "output-transcript" });
          } else if (data.type === "response.output_text.delta" && typeof data.delta === "string") {
            push({ type: "text", text: data.delta, source: "model" });
          } else if (data.type === "response.done") {
            const response = providerRecord(data.response);
            const id = response?.id;
            if (response && typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)) {
              const usage = responseUsage(response, id);
              if (usage && !observedUsage.has(id)) {
                observedUsage.add(id);
                push({ type: "usage", usage });
              }
              if (finishedResponses.has(id)) return;
              if (finishedResponses.size >= 4096) { finish("OpenAI Realtime response limit reached", true); return; }
              finishedResponses.add(id);
            }
            responseActive = false;
            if (response?.status !== "completed") {
              finish("OpenAI Realtime response did not complete", true);
              return;
            }
            push({ type: "turn-end" });
          }
        } catch { finish("OpenAI Realtime returned an invalid or rejected message"); }
      }
      const session: RealtimeSession = {
        capabilities,
        async send(input: RealtimeInput) {
          if (input.type === "text") {
            if (!input.text || Buffer.byteLength(input.text) > 16384) throw new Error("Invalid OpenAI Realtime text size");
            if (responseActive) throw new Error("OpenAI Realtime is already responding");
            sendWire({ type: "conversation.item.create", item: {
              type: "message", role: "user", content: [{ type: "input_text", text: input.text }],
            } });
            responseActive = true;
            try { sendWire({ type: "response.create" }); }
            catch {
              finish("OpenAI Realtime text was submitted but response creation failed");
              throw new Error("OpenAI Realtime closed without confirming the response");
            }
          } else if (input.type === "audio") {
            if (!input.pcm16le.byteLength || input.pcm16le.byteLength > 48000 || input.pcm16le.byteLength % 2 !== 0)
              throw new Error("Invalid OpenAI Realtime PCM16LE chunk");
            sendWire({ type: "input_audio_buffer.append", audio: Buffer.from(input.pcm16le).toString("base64") });
          } else {
            // OpenAI accepts individual image items, not a video stream.
            if (!input.bytes.byteLength || input.bytes.byteLength > MAX_FRAME ||
                !["image/jpeg", "image/png"].includes(input.mimeType)) throw new Error("Invalid OpenAI Realtime image");
            if (performance.now() - lastFrameAt < 1000) throw new Error("OpenAI Realtime images must be at most 1 FPS");
            sendWire({ type: "conversation.item.create", item: {
              type: "message", role: "user", content: [{ type: "input_image", image_url: `data:${input.mimeType};base64,${Buffer.from(input.bytes).toString("base64")}` }],
            } });
            lastFrameAt = performance.now();
          }
        },
        async *events() {
          if (consumed) throw new Error("OpenAI Realtime events already have a consumer");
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
