/**
 * Browser-safe unified model protocol types shared across `@duya/ai`,
 * `@duya/harness`, `@duya/client`, and `@duya/ui`.
 *
 * Strictly zero Node APIs and zero Harness-specific persistence concepts.
 */

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; signature?: string; redactedData?: string; providerMeta?: Record<string, unknown> }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; ok: boolean; content: string };

export type CatalogSource =
  | "user_override"
  | "account_discovered"
  | "provider_discovered"
  | "builtin"
  | "fallback"
  | "unknown";

export type ModelMatchKind = "exact" | "alias" | "family_fallback" | "unknown";

export type ModelInputModality = "text" | "image" | "pdf";

export interface ModelCostTier {
  aboveInputTokens: number;
  inputMicrosUsdPerMTok: number;
  outputMicrosUsdPerMTok: number;
  cacheReadMicrosUsdPerMTok?: number;
  cacheWriteMicrosUsdPerMTok?: number;
}

export interface ModelPricing {
  inputMicrosUsdPerMTok: number;
  outputMicrosUsdPerMTok: number;
  cacheReadMicrosUsdPerMTok?: number;
  cacheWriteMicrosUsdPerMTok?: number;
  /** Long-context request tiers ordered by input threshold ascending. */
  tiers?: ReadonlyArray<ModelCostTier>;
}

export interface ModelThinkingCapabilities {
  supported: boolean;
  effortLevels?: ReadonlyArray<string>;
}

export interface ModelCapabilities {
  contextWindow: number;
  maxOutputTokens?: number;
  inputModalities: ReadonlyArray<ModelInputModality>;
  supportsTools: boolean;
  supportsPromptCache: boolean;
  thinking?: ModelThinkingCapabilities;
}

export interface ModelSpec {
  providerId: string;
  modelId: string;
  displayName?: string;
  aliases?: ReadonlyArray<string>;
  canonicalFamily?: string;
  capabilities?: Partial<ModelCapabilities>;
  pricing?: ModelPricing;
  source?: CatalogSource;
  matchKind?: ModelMatchKind;
}

export interface ResolvedModelSpec extends ModelSpec {
  source: CatalogSource;
  matchKind: ModelMatchKind;
}

export interface ModelCostEstimate {
  /** Undefined when pricing is unknown so callers do not confuse unknown with $0.00. */
  microsUsd?: number;
  source: CatalogSource;
  approximate: boolean;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** Cost in USD micro-dollars ($1 = 1_000_000), aligned with Kernel UsageTotals.cost_micros_usd. */
  costMicrosUsd?: number;
  costSource?: CatalogSource;
  costApproximate?: boolean;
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

export type ApiFamily =
  | "anthropic-messages"
  | "openai-chat"
  | "openai-responses"
  | "bedrock-converse"
  | "google-vertex";

export type AIErrorCode = "auth_invalid" | "auth_expired" | "rate_limited" |
  "context_overflow" | "overloaded" | "invalid_request" | "aborted" | "protocol_error";

/** Public metadata only. Credentials are resolved inside the Host on each call. */
export interface ModelProfile {
  id: string;
  providerId: string;
  modelId: string;
  accountId: string;
  baseUrlOverride?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputMicrosUsdPerMTok?: number;
  outputMicrosUsdPerMTok?: number;
  cacheReadMicrosUsdPerMTok?: number;
  cacheWriteMicrosUsdPerMTok?: number;
  specOverride?: Partial<Omit<ModelSpec, "providerId" | "modelId">>;
}

export interface AuthAccountMeta {
  accountId: string;
  providerId: string;
  authType: "api_key" | "oauth";
  label: string;
  status: "ready" | "expired" | "needs_reauth" | "error";
  expiresAt?: number;
}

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
