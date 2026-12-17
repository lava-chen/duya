import type {
  RealtimeInput,
  RealtimeOpenOptions,
  RealtimeSession as ProviderSession,
  RealtimeToolDeclaration,
} from "@duya/ai/realtime";
import { buildGeminiLiveToolsDeclaration } from "./gemini-live.js";
import type { RealtimeSession, RealtimeSessionEvents, RealtimeToolResponse } from "./types.js";

/** Host binds the reviewed model profile and owns its credentials, never the actor or renderer. */
export interface LiveRealtimeHostPort {
  readonly maxFrameBytes?: number;
  open(options: Omit<RealtimeOpenOptions, "modelId">): Promise<ProviderSession>;
}

export interface HostProviderBridgeOptions {
  readonly host: LiveRealtimeHostPort;
  readonly mode: "observe" | "control";
  readonly instructions?: string;
  /** Enable only for a trusted profile known to support asynchronous tool scheduling. */
  readonly asynchronousTools?: boolean;
  readonly events?: RealtimeSessionEvents;
}

const MAX_FRAMES_B64 = 700_000;
const MAX_AUDIO_B64 = 24_000;
const MAX_CALLS_PER_SESSION = 2048;

function bytesFromBase64(value: string, maximum: number): Buffer | undefined {
  if (value.length === 0 || value.length > maximum || value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return;
  return Buffer.from(value, "base64");
}

/** Producer is always a 16 kHz mono PCM16 capture stream; some providers take 24 kHz. */
function resampleAudio(bytes: Buffer, hz: number): Uint8Array | undefined {
  if (bytes.length === 0 || bytes.length % 2) return;
  if (hz === 16_000) return bytes;
  if (hz !== 24_000 || bytes.length % 4) return;
  const samples = bytes.length / 2;
  const result = Buffer.alloc(bytes.length * 3 / 2);
  for (let i = 0; i < samples * 3 / 2; i++) {
    const position = i * 2 / 3;
    const left = Math.floor(position);
    const a = bytes.readInt16LE(left * 2);
    const b = bytes.readInt16LE(Math.min(left + 1, samples - 1) * 2);
    result.writeInt16LE(Math.round(a + (b - a) * (position - left)), i * 2);
  }
  return result;
}

// The legacy Gemini route still needs its original wire schema; translate only at this bridge.
function portableSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { type, properties, items, ...rest } = schema;
  return {
    ...rest,
    ...(typeof type === "string" && { type: type.toLowerCase() }),
    ...(properties != null && typeof properties === "object" && { properties: Object.fromEntries(
      Object.entries(properties as Record<string, Record<string, unknown>>).map(([name, value]) => [name, portableSchema(value)]),
    ) }),
    ...(items != null && typeof items === "object" && { items: portableSchema(items as Record<string, unknown>) }),
  };
}

const responseDelivery = { SILENT: "silent", WHEN_IDLE: "when-idle", INTERRUPT: "interrupt" } as const;

function checkSchema(value: unknown, schema: Record<string, unknown>): boolean {
  switch (schema.type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const properties = schema.properties as Record<string, Record<string, unknown>>;
      const values = value as Record<string, unknown>;
      const required = (schema.required ?? []) as string[];
      return required.every((key) => Object.hasOwn(values, key)) &&
        Object.entries(values).every(([key, entry]) =>
          Object.hasOwn(properties, key) && checkSchema(entry, properties[key]!));
    }
    case "array":
      return Array.isArray(value) && value.length <= 32 &&
        value.every((item) => checkSchema(item, schema.items as Record<string, unknown>));
    case "string":
      return typeof value === "string" && value.length <= 4096 &&
        (!Array.isArray(schema.enum) || schema.enum.includes(value));
    case "integer":
      return Number.isSafeInteger(value) && Math.abs(value as number) <= 1_000_000;
    case "boolean": return typeof value === "boolean";
    default: return false;
  }
}

export class HostProviderRealtimeSession implements RealtimeSession {
  private readonly controller = new AbortController();
  private readonly events: RealtimeSessionEvents;
  private readonly declarations: ReadonlyMap<string, RealtimeToolDeclaration>;
  private readonly seenCalls = new Map<string, string>();
  private readonly responseSent = new Set<string>();
  private closed = false;
  private session?: ProviderSession;
  private connecting?: Promise<void>;
  private readonly busy = new Set<RealtimeInput["type"]>();
  private pendingResponses = 0;
  private lastFrameAt = -Infinity;

  constructor(private readonly options: HostProviderBridgeOptions) {
    this.events = options.events ?? {};
    const declarations = options.mode === "control"
      ? (buildGeminiLiveToolsDeclaration()[0]?.functionDeclarations ?? []).map(
        ({ name, description, parameters }): RealtimeToolDeclaration => ({
          name, description, parameters: portableSchema(parameters),
          execution: options.asynchronousTools ? "concurrent" : "blocking",
        }),
      )
      : [];
    this.declarations = new Map(declarations.map((tool) => [tool.name, tool]));
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Realtime bridge is closed"));
    return this.connecting ??= this.start();
  }

  private async start(): Promise<void> {
    const session = await this.options.host.open({
      signal: this.controller.signal,
      instructions: this.options.instructions,
      ...(this.declarations.size > 0 ? { tools: [...this.declarations.values()] } : {}),
    });
    if (this.closed) {
      await session.close();
      return;
    }
    this.session = session;
    if (this.options.mode === "control" && (!session.capabilities.tools || !session.sendToolResponses ||
        (this.options.asynchronousTools && session.capabilities.toolExecution !== "concurrent"))) {
      await this.close();
      throw new Error("The selected realtime provider does not support governed tool calls");
    }
    void this.consume(session);
  }

  private async consume(session: ProviderSession): Promise<void> {
    try {
      for await (const event of session.events()) {
        if (this.closed) return;
        switch (event.type) {
          case "text":
            if (event.source !== "input-transcript") this.events.onTextDelta?.(event.text);
            break;
          case "audio":
            this.events.onAudioDelta?.(Buffer.from(event.pcm16le).toString("base64"), `audio/pcm;rate=${event.sampleRate}`);
            break;
          case "interrupted": this.events.onInterrupted?.(); break;
          case "turn-end": this.events.onTurnComplete?.(); break;
          case "go-away":
            this.fail();
            return;
          case "tool-call": {
            if (this.options.mode !== "control" || !session.capabilities.tools) {
              this.fail();
              return;
            }
            const accepted: typeof event.calls[number][] = [];
            for (const call of event.calls) {
              if (this.seenCalls.has(call.id)) {
                // The same provider action must not mint a second mutating Kernel call.
                continue;
              }
              const tool = this.declarations.get(call.name);
              if (!tool || this.seenCalls.size >= MAX_CALLS_PER_SESSION || !checkSchema(call.args, tool.parameters)) {
                this.fail();
                return;
              }
              this.seenCalls.set(call.id, call.name);
              accepted.push(call);
            }
            if (accepted.length) this.events.onToolCall?.(accepted);
            break;
          }
          case "tool-cancel": {
            const known = event.ids.filter((id) => this.seenCalls.has(id) && !this.responseSent.has(id));
            if (known.length) this.events.onToolCallCancellation?.(known);
            break;
          }
        }
      }
      if (!this.closed) this.fail();
    } catch {
      if (!this.closed) this.fail();
    }
  }

  sendText(text: string): void {
    if (this.session?.capabilities.textInput && text.trim()) this.send({ type: "text", text });
  }

  sendAudioChunk(pcm16Base64: string): void {
    const session = this.session;
    if (!session || this.closed || this.busy.has("audio")) return;
    const bytes = bytesFromBase64(pcm16Base64, MAX_AUDIO_B64);
    const pcm16le = bytes && resampleAudio(bytes, session.capabilities.audioInputHz);
    if (pcm16le) this.send({ type: "audio", pcm16le });
  }

  sendVideoFrame(jpegBase64: string): void {
    const rate = this.session?.capabilities.maxFrameRate ?? 0;
    const now = performance.now();
    if (this.closed || this.busy.has("frame") || !Number.isFinite(rate) || rate <= 0 ||
        now - this.lastFrameAt < Math.ceil(1000 / rate) + 5) return;
    const bytes = bytesFromBase64(jpegBase64, MAX_FRAMES_B64);
    if (!bytes || bytes.length > Math.min(512 * 1024, this.options.host.maxFrameBytes ?? Infinity) || bytes.length < 4 ||
        bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return;
    this.lastFrameAt = now;
    this.send({ type: "frame", mimeType: "image/jpeg", bytes });
  }

  // Host and Kernel allow one outstanding write across all modalities. The per-kind
  // credits below bound the queue while the independent event reader stays live.
  private writes: Promise<void> = Promise.resolve();

  private enqueue(write: () => Promise<void>, release: () => void): void {
    this.writes = this.writes.then(async () => {
      try {
        if (!this.closed) await write();
      } catch { this.fail(); }
      finally { release(); }
    });
  }

  private send(input: RealtimeInput): void {
    if (!this.session || this.closed) return;
    if (this.busy.has(input.type)) {
      if (input.type === "text") this.fail();
      return;
    }
    this.busy.add(input.type);
    this.enqueue(() => this.session!.send(input), () => this.busy.delete(input.type));
  }

  sendToolResponse(responses: readonly RealtimeToolResponse[]): void {
    const session = this.session;
    if (this.closed || this.options.mode !== "control" || !session?.sendToolResponses) return;
    const pending = responses.filter((response) => {
      if (this.seenCalls.get(response.id) !== response.name || this.responseSent.has(response.id)) return false;
      this.responseSent.add(response.id);
      return true;
    });
    if (!pending.length) return;
    if (this.pendingResponses >= 32) { this.fail(); return; }
    this.pendingResponses++;
    const wireResponses = pending.map(({ id, name, response, scheduling }) => ({
      id, name, response,
      ...(this.options.asynchronousTools && scheduling && { delivery: responseDelivery[scheduling] }),
    }));
    this.enqueue(() => session.sendToolResponses!(wireResponses), () => this.pendingResponses--);
  }

  private fail(): void {
    if (this.closed) return;
    void this.close().catch(() => {});
    this.events.onError?.(new Error("Realtime provider session ended; nothing will be replayed"));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    await this.session?.close();
  }
}
