/**
 * Browser-safe unified model protocol types shared across `@duya/ai`,
 * `@duya/harness`, `@duya/client`, and `@duya/ui`.
 *
 * Strictly zero Node APIs and zero Harness-specific persistence concepts.
 */

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; signature?: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; ok: boolean; content: string };

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Cost in USD micro-dollars ($1 = 1_000_000), aligned with Kernel UsageTotals.cost_micros_usd. */
  costMicrosUsd?: number;
}

export type ModelStreamDelta =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "signature_delta"; signature: string }
  | { type: "tool_call_delta"; toolCallId: string; name?: string; argsDelta: string };

export interface ModelMessage {
  role: "user" | "assistant";
  content: ContentBlock[];
}

export interface ModelToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ModelCompleteRequest {
  system?: string;
  messages: ModelMessage[];
  tools?: ModelToolDef[];
  maxTokens?: number;
  temperature?: number;
}

export type ModelStopReason = "end_turn" | "tool_use" | "max_tokens";

export interface ModelCompleteResponse {
  content: ContentBlock[];
  stopReason: ModelStopReason;
  usage: TokenUsage;
  model: string;
}

export function isModelStreamDelta(value: unknown): value is ModelStreamDelta {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  switch (record.type) {
    case "text_delta":
    case "thinking_delta":
      return typeof record.text === "string";
    case "signature_delta":
      return typeof record.signature === "string";
    case "tool_call_delta":
      return (
        typeof record.toolCallId === "string" &&
        typeof record.argsDelta === "string" &&
        (record.name === undefined || typeof record.name === "string")
      );
    default:
      return false;
  }
}
