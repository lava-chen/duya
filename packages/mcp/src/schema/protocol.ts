/**
 * Known MCP protocol revisions, newest first.
 *
 * `2026-07-28` is the first *modern* (stateless) revision: no `initialize` handshake, no
 * protocol-level sessions, every request carries its own version/capabilities in `_meta`.
 * Everything at or below `2025-11-25` is *legacy* and requires the `initialize` handshake.
 */
export const MCP_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

export const LATEST_MCP_PROTOCOL_VERSION: McpProtocolVersion = "2026-07-28";

/** Newest revision that still uses the `initialize` handshake. */
export const LATEST_LEGACY_MCP_PROTOCOL_VERSION: McpProtocolVersion = "2025-11-25";

/** Revisions that convey version/identity/capabilities as per-request `_meta`. */
export const MODERN_MCP_PROTOCOL_VERSIONS = ["2026-07-28"] as const;

/** Revisions that establish a session through an `initialize` handshake. */
export const LEGACY_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

/**
 * A protocol revision is modern when it declares metadata per request instead of handshaking.
 * Unknown strings are treated as legacy so an unrecognised server still gets a handshake attempt.
 */
export function isModernProtocolVersion(version: string): boolean {
  return (MODERN_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

export function isKnownProtocolVersion(version: string): version is McpProtocolVersion {
  return (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

// ---------------------------------------------------------------------------
// Reserved `_meta` keys (2026-07-28)
// ---------------------------------------------------------------------------

export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
export const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
export const META_LOG_LEVEL = "io.modelcontextprotocol/logLevel";
export const META_SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";

/** Every `_meta` key this implementation reads or writes. */
export const MCP_RESERVED_META_KEYS = [
  META_PROTOCOL_VERSION,
  META_CLIENT_INFO,
  META_CLIENT_CAPABILITIES,
  META_SERVER_INFO,
  META_LOG_LEVEL,
  META_SUBSCRIPTION_ID,
] as const;

// ---------------------------------------------------------------------------
// JSON-RPC / MCP error codes
// ---------------------------------------------------------------------------

export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;

/** 2026-07-28: HTTP headers disagree with the request body, or a required header is missing. */
export const MCP_ERROR_HEADER_MISMATCH = -32020;
/** 2026-07-28: the server needs a client capability that was not advertised. */
export const MCP_ERROR_MISSING_CLIENT_CAPABILITY = -32021;
/** 2026-07-28: the server does not implement the requested protocol version. */
export const MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** Legacy (2025-11-25 and earlier) resource-not-found code; still accepted from old servers. */
export const LEGACY_ERROR_RESOURCE_NOT_FOUND = -32002;

/**
 * Error codes that only a modern server emits. Seeing one means "this server speaks modern MCP",
 * so the client must NOT fall back to the `initialize` handshake.
 */
export const MODERN_ONLY_ERROR_CODES: readonly number[] = [
  MCP_ERROR_HEADER_MISMATCH,
  MCP_ERROR_MISSING_CLIENT_CAPABILITY,
  MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
];

// ---------------------------------------------------------------------------
// Result types & MRTR
// ---------------------------------------------------------------------------

export const RESULT_TYPE_COMPLETE = "complete";
export const RESULT_TYPE_INPUT_REQUIRED = "input_required";

export type McpResultType = typeof RESULT_TYPE_COMPLETE | typeof RESULT_TYPE_INPUT_REQUIRED;

/** Server-assigned key -> server-to-client request embedded in an `InputRequiredResult`. */
export type McpInputRequests = Record<string, { method: string; params?: Record<string, unknown> }>;

/** Server-assigned key -> the client's result for the matching `inputRequests` entry. */
export type McpInputResponses = Record<string, unknown>;

export interface McpInputRequiredResult {
  resultType: typeof RESULT_TYPE_INPUT_REQUIRED;
  inputRequests?: McpInputRequests;
  /** Opaque server-owned blob. Must be echoed verbatim; never inspected or modified. */
  requestState?: string;
}

// ---------------------------------------------------------------------------
// Caching hints (SEP-2549)
// ---------------------------------------------------------------------------

export type McpCacheScope = "public" | "private";

export interface McpCacheableResult {
  /** Freshness hint in milliseconds; 0 means "do not cache". */
  ttlMs?: number;
  cacheScope?: McpCacheScope;
}

// ---------------------------------------------------------------------------
// Subscriptions (SEP-2575)
// ---------------------------------------------------------------------------

export interface McpSubscriptionFilter {
  toolsListChanged?: boolean;
  promptsListChanged?: boolean;
  resourcesListChanged?: boolean;
  resourceSubscriptions?: string[];
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Wire Types
// ---------------------------------------------------------------------------

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

// ---------------------------------------------------------------------------
// MCP Capability & Implementation Info
// ---------------------------------------------------------------------------

export interface McpImplementationInfo {
  name: string;
  version: string;
  title?: string;
  /** 2025-11-25+: human-readable context; not verified by the protocol. */
  description?: string;
}

export interface McpServerCapabilities {
  tools?: { listChanged?: boolean };
  resources?: { subscribe?: boolean; listChanged?: boolean };
  prompts?: { listChanged?: boolean };
  logging?: Record<string, unknown>;
  completions?: Record<string, unknown>;
  experimental?: Record<string, unknown>;
  /** 2026-07-28: extension id -> per-extension settings. */
  extensions?: Record<string, unknown>;
}

export interface McpClientCapabilities {
  roots?: { listChanged?: boolean };
  sampling?: Record<string, unknown>;
  elicitation?: Record<string, unknown>;
  experimental?: Record<string, unknown>;
  /** 2026-07-28: extension id -> per-extension settings. */
  extensions?: Record<string, unknown>;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: McpServerCapabilities;
  serverInfo: McpImplementationInfo;
  instructions?: string;
}

/**
 * `server/discover` result (2026-07-28). Servers MUST implement this RPC; it replaces the
 * `initialize` handshake as the way to learn supported versions, capabilities, and identity.
 */
export interface McpServerDiscoverResult extends McpCacheableResult {
  resultType?: string;
  supportedVersions?: string[];
  capabilities?: McpServerCapabilities;
  instructions?: string;
  _meta?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Tools, Resources, Prompts & Content Blocks
// ---------------------------------------------------------------------------

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  /** 2025-11-25+: icon metadata for UI surfaces. */
  icons?: unknown[];
  _meta?: Record<string, unknown>;
}

export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: McpPromptArgument[];
}

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: McpResourceContent }
  | { type: "resource_link"; uri: string; name?: string; description?: string; mimeType?: string };

export interface McpCallToolResult {
  content: McpContentBlock[];
  /**
   * 2026-07-28 (SEP-2106) allows any JSON value here, not just objects.
   * Callers that need an object must narrow it themselves.
   */
  structuredContent?: unknown;
  isError?: boolean;
  /** 2026-07-28: absent means "complete" for backwards compatibility. */
  resultType?: string;
  _meta?: Record<string, unknown>;
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: McpContentBlock;
}

export interface McpGetPromptResult {
  description?: string;
  messages: McpPromptMessage[];
  resultType?: string;
  _meta?: Record<string, unknown>;
}

export interface McpProgressNotification {
  progressToken: string | number;
  progress: number;
  total?: number;
  message?: string;
}

export interface McpLogNotification {
  level: "debug" | "info" | "notice" | "warning" | "error" | "critical" | "alert" | "emergency";
  logger?: string;
  data: unknown;
}

export interface McpRoot {
  uri: string;
  name?: string;
}
