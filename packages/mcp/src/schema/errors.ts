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
  | "output_limit_exceeded";

export interface McpErrorOptions {
  code: McpErrorCode;
  message: string;
  retryable?: boolean;
  serverId?: string;
  toolName?: string;
  rpcCode?: number;
  cause?: unknown;
}

export class McpError extends Error {
  readonly code: McpErrorCode;
  readonly retryable: boolean;
  readonly serverId?: string;
  readonly toolName?: string;
  readonly rpcCode?: number;

  constructor(options: McpErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "McpError";
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.serverId = options.serverId;
    this.toolName = options.toolName;
    this.rpcCode = options.rpcCode;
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
