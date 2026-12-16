export type RealtimeInput =
  | { type: "text"; text: string }
  | { type: "audio"; pcm16le: Uint8Array }
  | { type: "frame"; bytes: Uint8Array; mimeType: "image/jpeg" | "image/png" };

export interface RealtimeToolDeclaration {
  readonly name: string;
  readonly description?: string;
  /** JSON Schema describing an object. */
  readonly parameters: Record<string, unknown>;
  /** Whether generation must wait for the result. Defaults to blocking. */
  readonly execution?: "blocking" | "concurrent";
}

export interface RealtimeToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface RealtimeToolResponse {
  readonly id: string;
  readonly name: string;
  readonly response: Record<string, unknown>;
  /** How a concurrent result may affect generation. */
  readonly delivery?: "silent" | "when-idle" | "interrupt";
}

export interface RealtimeUsageCounts {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  /** Included in inputTokens, not an additional input charge. */
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly toolPromptTokens?: number;
}

export interface RealtimeUsageModalityCount {
  readonly modality: string;
  readonly tokens: number;
}

interface RealtimeUsageFields {
  readonly counts: RealtimeUsageCounts;
  readonly breakdown?: Readonly<Partial<Record<
    "input" | "output" | "cached-input" | "tool-prompt",
    readonly RealtimeUsageModalityCount[]
  >>>;
}

export type RealtimeUsageObservation = RealtimeUsageFields & (
  | { readonly scope: "response"; readonly responseId: string; readonly status?: "completed" | "cancelled" | "failed" | "incomplete" }
  | { readonly scope: "unspecified"; readonly responseId?: never }
);

export type RealtimeEvent =
  | { type: "audio"; pcm16le: Uint8Array; sampleRate: number }
  | { type: "text"; text: string; source: "input-transcript" | "output-transcript" | "model" }
  | { type: "interrupted" }
  | { type: "turn-end" }
  | { type: "tool-call"; calls: readonly RealtimeToolCall[] }
  | { type: "tool-cancel"; ids: readonly string[] }
  | { type: "go-away" }
  /** Provider-reported usage only; never represents a complete session total. */
  | { type: "usage"; usage: RealtimeUsageObservation };

export interface RealtimeCapabilities {
  readonly audioInputHz: number;
  readonly audioOutputHz: number;
  readonly maxFrameRate: number;
  readonly frameMode: "sampled-video" | "image-item";
  readonly textInput: boolean;
  readonly serverInterruption: boolean;
  readonly manualInterruption: boolean;
  readonly resumption: boolean;
  readonly tools: boolean;
  /** Strongest tool execution mode configured for this session, if tools are enabled. */
  readonly toolExecution?: "blocking" | "concurrent";
}

export interface RealtimeSession {
  readonly capabilities: RealtimeCapabilities;
  send(input: RealtimeInput): Promise<void>;
  sendToolResponses?(responses: readonly RealtimeToolResponse[]): Promise<void>;
  /** Single consumer. Call close() in a finally block to end a pending read. */
  events(): AsyncIterable<RealtimeEvent>;
  close(): Promise<void>;
}

export interface RealtimeOpenOptions {
  modelId: string;
  instructions?: string;
  signal?: AbortSignal;
  tools?: readonly RealtimeToolDeclaration[];
}

export interface RealtimeAdapter {
  open(options: RealtimeOpenOptions): Promise<RealtimeSession>;
}
