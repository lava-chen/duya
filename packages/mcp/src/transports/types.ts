import type { JsonRpcMessage } from "../schema/protocol.js";

export interface McpTransportHandlers {
  onMessage: (message: JsonRpcMessage) => void;
  onError: (error: Error) => void;
  onClose: (reason?: string) => void;
}

/**
 * Handle for a long-lived response stream (2026-07-28 `subscriptions/listen`).
 * Closing it is the cancellation signal on HTTP; on stdio the caller must additionally
 * send `notifications/cancelled`.
 */
export interface McpStreamHandle {
  /** Resolves when the server ends the stream gracefully (a JSON-RPC response arrives). */
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export interface McpTransport {
  readonly type: "stdio" | "streamable-http" | "in-memory";
  start(handlers: McpTransportHandlers, signal?: AbortSignal): Promise<void>;
  send(message: JsonRpcMessage, signal?: AbortSignal, toolSchema?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
  getStderrTail?(): string | null;
  /**
   * Declares the negotiated protocol version so the transport can mirror it into
   * `MCP-Protocol-Version` and decide whether modern request headers apply.
   */
  setProtocolVersion?(version: string): void;
  /**
   * Opens a long-lived response stream without blocking `send()`.
   * Transports without a per-request stream concept (stdio, in-memory) omit this;
   * callers then fall back to a plain `send()`.
   */
  openStream?(
    message: JsonRpcMessage,
    onMessage: (message: JsonRpcMessage) => void,
    signal?: AbortSignal,
  ): Promise<McpStreamHandle>;
}

export interface McpLogger {
  debug?(message: string, fields?: Record<string, unknown>): void;
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
  error?(message: string, fields?: Record<string, unknown>): void;
}
