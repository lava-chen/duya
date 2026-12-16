/**
 * Browser-safe unified model protocol types used by model adapters and Agent presentation.
 *
 * Strictly zero Node APIs and zero Harness-specific persistence concepts.
 */

export type CacheHint = "prefix_boundary" | "ephemeral";

export interface BlobRef {
  uri: string;
  mimeType: string;
  sha256?: string;
  bytes?: number;
}

export interface SystemPart {
  text: string;
  cacheHint?: CacheHint;
}

export type AttachmentOrigin =
  | { kind: "local_file" | "clipboard" }
  | { kind: "workspace_selection"; path: string }
  | { kind: "agent_reply_selection"; entryId: string }
  | { kind: "user_message_selection"; entryId: string }
  | { kind: "mcp_resource"; serverId: string; uri: string };

export type ContentBlock =
  | { type: "text"; text: string; cacheHint?: CacheHint; phase?: "commentary" | "final_answer"; providerMeta?: Record<string, unknown> }
  | { type: "image"; url: string; mimeType?: string; cacheHint?: CacheHint }
  | {
      type: "thinking";
      text: string;
      /** Originating provider id (e.g. "anthropic", "openai-responses") for safe cross-model replay. */
      provider?: string;
      signature?: string;
      redactedData?: string;
      providerMeta?: Record<string, unknown>;
    }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; providerMeta?: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; ok: boolean; content: string; cacheHint?: CacheHint }
  | { type: "blob_ref"; uri: string; mimeType: string; name?: string; attachmentOrigin?: AttachmentOrigin; sha256?: string; bytes?: number; pdfPreview?: { sha256: string; bytes: number }; cacheHint?: CacheHint }
  | { type: "opaque"; provider: string; payload: unknown };

export function flattenSystemPrompt(system?: string | ReadonlyArray<SystemPart>): string {
  if (!system) return "";
  if (typeof system === "string") return system;
  return system
    .map((p) => p.text)
    .filter((t) => t.length > 0)
    .join("\n\n");
}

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
  /**
   * Provider prompt-cache retention in milliseconds, when the provider
   * documents one. Agents use it to time opportunistic compaction: compressing
   * while the cache is still valid throws away a reusable prefix. Undefined
   * means "unknown, use the caller's default".
   */
  promptCacheTtlMs?: number;
  thinking?: ModelThinkingCapabilities;
}

export interface ModelIdentity {
  readonly providerId: string;
  readonly modelId: string;
}

/** Discovery and pricing metadata only; never interpreted as permission or a provider registration. */
export interface ModelInterfaceSpec {
  readonly id: `${string}@${number}`;
  readonly protocol: string;
  readonly features?: readonly string[];
  readonly limits?: Readonly<Record<string, number>>;
  readonly pricing?: ReadonlyArray<{ readonly unit: string; readonly microsUsdPerUnit: number }>;
}

export interface ModelSpec extends ModelIdentity {
  readonly interfaces?: readonly ModelInterfaceSpec[];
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
  /** Input not included in cacheReadTokens or cacheWriteTokens. */
  inputTokens: number;
  outputTokens: number;
  /** Input served from cache; omitted when the provider does not report it. */
  cacheReadTokens?: number;
  /** Input used to create a cache entry, not a cache hit. */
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
  cacheHint?: CacheHint;
}

export interface ModelToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  cacheHint?: CacheHint;
  strict?: boolean;
}

export interface ModelCompleteRequest {
  system?: string | SystemPart[];
  messages: ModelMessage[];
  tools?: ModelToolDef[];
  maxTokens?: number;
  temperature?: number;
  toolChoice?: "auto" | "none" | "required" | { name: string };
  parallelToolCalls?: boolean;
  /** Requested reasoning effort; unsupported providers must reject it. */
  reasoningEffort?: "low" | "medium" | "high" | "xhigh";
  /** Provider-specific pass-through options (e.g. previousResponseId, cachedContent, reasoningEffort). */
  providerOptions?: Record<string, unknown>;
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
  /** Non-secret provider configuration, overridden by per-request options. */
  providerOptions?: Record<string, unknown>;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputMicrosUsdPerMTok?: number;
  outputMicrosUsdPerMTok?: number;
  cacheReadMicrosUsdPerMTok?: number;
  cacheWriteMicrosUsdPerMTok?: number;
  specOverride?: Partial<Omit<ModelSpec, "providerId" | "modelId" | "interfaces">>;
}

export interface AuthAccountMeta {
  accountId: string;
  providerId: string;
  authType: "api_key" | "oauth";
  label: string;
  status: "ready" | "expired" | "needs_reauth" | "error";
  /** Required for an API key registered to a custom compatible origin. */
  endpointOrigin?: string;
  endpointBaseUrl?: string;
  expiresAt?: number;
}

export interface ModelCompleteResponse {
  content: ContentBlock[];
  stopReason: ModelStopReason;
  usage: TokenUsage;
  model: string;
  responseId?: string;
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
