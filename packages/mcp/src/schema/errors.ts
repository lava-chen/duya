export type McpErrorCode =
  | "invalid_config"
  | "invalid_uri"
  | "workspace_untrusted"
  | "server_not_found"
  | "server_not_ready"
  | "tool_not_found"
  | "transport_error"
  | "protocol_error"
  | "rpc_error"
  | "timeout"
  | "cancelled"
  | "auth_required"
  | "auth_failed"
  | "ssrf_blocked"
  | "output_limit_exceeded"
  /** 2026-07-28: server rejected the requested protocol version (-32022). */
  | "unsupported_protocol_version"
  /** 2026-07-28: HTTP headers disagree with the body, or a required header is missing (-32020). */
  | "header_mismatch"
  /** 2026-07-28: server needs a client capability that was not advertised (-32021). */
  | "missing_client_capability"
  /** 2026-07-28: an `input_required` result could not be satisfied (no handler, or round cap hit). */
  | "input_required_unsatisfied";

export interface McpErrorOptions {
  code: McpErrorCode;
  message: string;
  retryable?: boolean;
  serverId?: string;
  toolName?: string;
  rpcCode?: number;
  cause?: unknown;
  /** Structured JSON-RPC `error.data` payload, kept verbatim for negotiation decisions. */
  rpcData?: unknown;
}

export class McpError extends Error {
  readonly code: McpErrorCode;
  readonly retryable: boolean;
  readonly serverId?: string;
  readonly toolName?: string;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;

  constructor(options: McpErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "McpError";
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.serverId = options.serverId;
    this.toolName = options.toolName;
    this.rpcCode = options.rpcCode;
    this.rpcData = options.rpcData;
  }
}

export type McpIssueSeverity = "info" | "warning" | "error";

export interface McpIssue {
  readonly code:
    | "workspace_untrusted"
    | "server_shadowed"
    | "invalid_server_config"
    | "connect_failed"
    | "protocol_warning"
    | "mount_failed";
  readonly severity: McpIssueSeverity;
  readonly serverId: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}
