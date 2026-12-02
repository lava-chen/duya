import type { JsonRpcMessage } from "../schema/protocol.js";

export interface McpTransportHandlers {
  onMessage: (message: JsonRpcMessage) => void;
  onError: (error: Error) => void;
  onClose: (reason?: string) => void;
}

export interface McpTransport {
  readonly type: "stdio" | "streamable-http" | "in-memory";
  start(handlers: McpTransportHandlers, signal?: AbortSignal): Promise<void>;
  send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
  getStderrTail?(): string | null;
}

export interface McpLogger {
  debug?(message: string, fields?: Record<string, unknown>): void;
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
  error?(message: string, fields?: Record<string, unknown>): void;
}
