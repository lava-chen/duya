import type { McpOAuthCoordinator } from "../auth/oauth.js";
import type { McpOAuthClientConfig } from "../auth/types.js";
import type { McpStreamableHttpTransportConfig } from "../schema/config.js";
import { McpError } from "../schema/errors.js";
import { LATEST_MCP_PROTOCOL_VERSION, type JsonRpcMessage } from "../schema/protocol.js";
import type { McpTransport, McpTransportHandlers } from "./types.js";

export interface StreamableHttpTransportOptions {
  serverId: string;
  config: McpStreamableHttpTransportConfig;
  /** Resolved headers (after secret:// substitution or auth token injection). */
  resolvedHeaders?: Record<string, string>;
  /** Optional dynamic header provider (e.g. OAuth Bearer token). */
  getAuthHeaders?: () => Promise<Record<string, string>>;
  /** Optional OAuth 2.1 coordinator for automatic Bearer injection and bounded single 401 retry. */
  oauth?: {
    coordinator: McpOAuthCoordinator;
    config: McpOAuthClientConfig;
  };
  fetchImpl?: typeof fetch;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function validateMcpHttpUrl(
  rawUrl: string,
  serverId: string,
  allowInsecureLocalhost = false,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpError({
      code: "invalid_config",
      serverId,
      message: `Invalid MCP HTTP URL for server '${serverId}'`,
    });
  }

  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (parsed.protocol === "http:" && allowInsecureLocalhost && isLoopbackHost(parsed.hostname)) {
    return parsed;
  }
  throw new McpError({
    code: "ssrf_blocked",
    serverId,
    message: `MCP HTTP transport requires HTTPS (got '${parsed.protocol}' for '${parsed.hostname}')`,
  });
}

async function cancelBodySafely(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Ignore body cancellation errors.
  }
}

/**
 * CRLF-safe SSE stream parser that extracts JSON-RPC messages from `data:` events.
 */
async function readSseJsonRpcStream(
  res: Response,
  onMessage: (msg: JsonRpcMessage) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload) return;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (parsed && typeof parsed === "object" && (parsed as { jsonrpc?: unknown }).jsonrpc === "2.0") {
        onMessage(parsed as JsonRpcMessage);
      }
    } catch {
      // Ignore non-JSON SSE keepalive/comment frames.
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let lineEnd: number;
      while ((lineEnd = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 1);
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }
        if (line === "") {
          flushEvent();
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("data:")) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().startsWith("data:")) {
      const val = buffer.trim().slice(5);
      dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
    }
    flushEvent();
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on already-closed stream.
    }
  }
}

/**
 * MCP Streamable HTTP Transport (Phase 1: POST JSON + SSE response stream, Mcp-Session-Id, DELETE).
 */
export class StreamableHttpTransport implements McpTransport {
  readonly type = "streamable-http" as const;
  private readonly endpointUrl: URL;
  private readonly fetchImpl: typeof fetch;
  private handlers: McpTransportHandlers | null = null;
  private sessionId: string | null = null;
  private protocolVersion: string = LATEST_MCP_PROTOCOL_VERSION;
  private closed = false;

  constructor(private readonly options: StreamableHttpTransportOptions) {
    this.endpointUrl = validateMcpHttpUrl(
      options.config.url,
      options.serverId,
      options.config.allowInsecureLocalhost,
    );
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  async start(handlers: McpTransportHandlers): Promise<void> {
    if (this.closed) {
      throw new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: "StreamableHttpTransport is already closed",
      });
    }
    this.handlers = handlers;
  }

  private async buildHeaders(overrideBearer?: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": this.protocolVersion,
    };
    const baseHeaders = this.options.resolvedHeaders ?? this.options.config.headers;
    if (baseHeaders) {
      for (const [k, v] of Object.entries(baseHeaders)) {
        headers[k.toLowerCase()] = v;
      }
    }
    if (overrideBearer) {
      headers.authorization = `Bearer ${overrideBearer}`;
    } else if (this.options.oauth) {
      const token = await this.options.oauth.coordinator.resolveAccessToken(
        this.options.oauth.config,
      );
      headers.authorization = `Bearer ${token}`;
    } else if (this.options.getAuthHeaders) {
      const authHeaders = await this.options.getAuthHeaders();
      for (const [k, v] of Object.entries(authHeaders)) {
        headers[k.toLowerCase()] = v;
      }
    }
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    return headers;
  }

  async send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: "StreamableHttpTransport is closed",
      });
    }

    let usedToken: string | undefined;
    if (this.options.oauth) {
      usedToken = await this.options.oauth.coordinator.resolveAccessToken(
        this.options.oauth.config,
        { signal },
      );
    }

    let res = await this.postOnce(message, await this.buildHeaders(usedToken), signal);

    // Bounded single 401 refresh + retry (strictly before any response body/delta is consumed).
    if (res.status === 401 && this.options.oauth && usedToken) {
      await cancelBodySafely(res);
      const refreshedToken = await this.options.oauth.coordinator.resolveAccessToken(
        this.options.oauth.config,
        { forceRefresh: true, rejectedToken: usedToken, signal },
      );
      res = await this.postOnce(message, await this.buildHeaders(refreshedToken), signal);
    }

    const returnedSession = res.headers.get("mcp-session-id");
    if (returnedSession) {
      this.sessionId = returnedSession;
    }

    if (res.status === 401 || res.status === 403) {
      await cancelBodySafely(res);
      throw new McpError({
        code: res.status === 401 ? "auth_required" : "auth_failed",
        serverId: this.options.serverId,
        message: `MCP server '${this.options.serverId}' rejected request with HTTP ${res.status}`,
        retryable: false,
      });
    }

    if (res.status === 202 || res.status === 204) {
      await cancelBodySafely(res);
      return;
    }

    if (!res.ok) {
      await cancelBodySafely(res);
      throw new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: `MCP server '${this.options.serverId}' returned HTTP ${res.status}`,
        retryable: res.status >= 500 || res.status === 429,
      });
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      await readSseJsonRpcStream(
        res,
        (msg) => {
          if (!this.closed) this.handlers?.onMessage(msg);
        },
        signal,
      );
      return;
    }

    if (contentType.includes("application/json")) {
      let body: unknown;
      try {
        body = await res.json();
      } catch (err) {
        throw new McpError({
          code: "protocol_error",
          serverId: this.options.serverId,
          message: `MCP server '${this.options.serverId}' returned invalid JSON`,
          cause: err,
        });
      }
      if (Array.isArray(body)) {
        for (const item of body) {
          if (item && typeof item === "object" && (item as { jsonrpc?: unknown }).jsonrpc === "2.0") {
            this.handlers?.onMessage(item as JsonRpcMessage);
          }
        }
      } else if (body && typeof body === "object" && (body as { jsonrpc?: unknown }).jsonrpc === "2.0") {
        this.handlers?.onMessage(body as JsonRpcMessage);
      }
      return;
    }

    await cancelBodySafely(res);
  }

  private async postOnce(
    message: JsonRpcMessage,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.fetchImpl(this.endpointUrl.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        signal,
      });
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw new McpError({
          code: "cancelled",
          serverId: this.options.serverId,
          message: "MCP HTTP request cancelled",
          cause: err,
        });
      }
      throw new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: `MCP HTTP request failed for '${this.options.serverId}'`,
        retryable: true,
        cause: err,
      });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sid = this.sessionId;
    this.sessionId = null;
    const handlers = this.handlers;
    this.handlers = null;

    if (sid) {
      try {
        const headers = await this.buildHeaders();
        headers["mcp-session-id"] = sid;
        const res = await this.fetchImpl(this.endpointUrl.toString(), {
          method: "DELETE",
          headers,
        });
        await cancelBodySafely(res);
      } catch {
        // Best-effort session termination.
      }
    }
    handlers?.onClose("closed");
  }
}
