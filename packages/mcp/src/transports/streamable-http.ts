import type { McpOAuthCoordinator } from "../auth/oauth.js";
import type { McpOAuthClientConfig } from "../auth/types.js";
import type { McpStreamableHttpTransportConfig } from "../schema/config.js";
import { McpError } from "../schema/errors.js";
import {
  LATEST_LEGACY_MCP_PROTOCOL_VERSION,
  MCP_ERROR_HEADER_MISMATCH,
  MCP_ERROR_MISSING_CLIENT_CAPABILITY,
  MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
  isModernProtocolVersion,
  type JsonRpcMessage,
} from "../schema/protocol.js";
import type {
  McpStreamHandle,
  McpTransport,
  McpTransportHandlers,
} from "./types.js";

/** Hard cap on a single JSON response body; a hostile server must not be able to OOM the host. */
const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;
/** Hard cap on one SSE event payload. */
const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;

/** Methods whose `Mcp-Name` header mirrors `params.name` or `params.uri`. */
const MCP_NAME_FROM_PARAMS = new Set(["tools/call", "resources/read", "prompts/get"]);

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
 * RFC 9110 header values are limited to visible ASCII plus space/tab. Anything else — and any
 * plain value that would collide with the sentinel itself — must be Base64-wrapped, otherwise
 * a tool name could smuggle CR/LF into the header block.
 */
function needsSentinelEncoding(value: string): boolean {
  if (value.startsWith("=?base64?") && value.endsWith("?=")) return true;
  if (value !== value.trim()) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const isVisibleAscii = code >= 0x21 && code <= 0x7e;
    const isSpaceOrTab = code === 0x20 || code === 0x09;
    if (!isVisibleAscii && !isSpaceOrTab) return true;
  }
  return false;
}

function encodeHeaderValue(value: string): string {
  if (!needsSentinelEncoding(value)) return value;
  const b64 = Buffer.from(value, "utf8").toString("base64");
  return `=?base64?${b64}?=`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isProtocolHeader(name: string): boolean {
  return name === "mcp-protocol-version" || name === "mcp-method" || name === "mcp-name" || name.startsWith("mcp-param-");
}

/** Mirrors only schema-designated parameters from the actual wire arguments. */
function parameterHeaders(schema: Record<string, unknown>, args: unknown, serverId: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  let totalBytes = 0;
  const invalid = () => new McpError({ code: "invalid_config", serverId, retryable: false,
    message: "Invalid or oversized MCP tool parameter header." });
  const visit = (properties: Record<string, unknown>, values: Record<string, unknown> | undefined, depth: number) => {
    if (depth > 16) throw invalid();
    for (const [key, definition] of Object.entries(properties)) {
      const property = record(definition);
      if (!property) continue;
      const value = values && Object.hasOwn(values, key) ? values[key] : undefined;
      if (Object.hasOwn(property, "x-mcp-header")) {
        const suffix = property["x-mcp-header"];
        if (typeof suffix !== "string" || !/^[!#$%&'*+.^_`|~A-Za-z0-9-]{1,128}$/.test(suffix) ||
            !["string", "integer", "boolean"].includes(String(property.type))) throw invalid();
        const header = "mcp-param-" + suffix.toLowerCase();
        if (seen.has(header) || seen.size >= 32) throw invalid();
        seen.add(header);
        if (value === undefined || value === null) continue;
        if (!(typeof value === "string" && property.type === "string") &&
            !(typeof value === "boolean" && property.type === "boolean") &&
            !(typeof value === "number" && property.type === "integer" && Number.isSafeInteger(value))) throw invalid();
        const encoded = encodeHeaderValue(String(value));
        totalBytes += Buffer.byteLength(header + encoded);
        if (totalBytes > 8192) throw invalid();
        headers[header] = encoded;
      } else {
        const children = record(property.properties);
        if (children) visit(children, record(value), depth + 1);
      }
    }
  };
  const properties = record(schema.properties);
  if (properties) visit(properties, record(args), 0);
  return headers;
}

/**
 * Reads a response body with a hard byte ceiling so an unbounded body cannot exhaust memory.
 */
async function readBodyWithLimit(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let total = 0;
  let out = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new McpError({
          code: "protocol_error",
          message: `MCP response body exceeded ${maxBytes} bytes`,
        });
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on already-closed stream.
    }
  }
}

/**
 * CRLF-safe SSE stream parser that extracts JSON-RPC messages from `data:` events.
 *
 * 2026-07-28 removed SSE resumability, so `id:` / `event:` fields and `Last-Event-ID` are
 * deliberately ignored; a broken stream simply loses the in-flight request.
 */
async function readSseJsonRpcStream(
  res: Response,
  onMessage: (msg: JsonRpcMessage) => void,
  signal?: AbortSignal,
  onStreamEnd?: () => void,
): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  let eventBytes = 0;

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    eventBytes = 0;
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
          const payload = val.startsWith(" ") ? val.slice(1) : val;
          eventBytes += Buffer.byteLength(payload, "utf8");
          if (eventBytes > MAX_SSE_EVENT_BYTES) {
            await reader.cancel().catch(() => {});
            throw new McpError({
              code: "protocol_error",
              message: `MCP SSE event exceeded ${MAX_SSE_EVENT_BYTES} bytes`,
            });
          }
          dataLines.push(payload);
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
    onStreamEnd?.();
  }
}

function extractRpcErrorCode(body: string): number | null {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown } };
    const code = parsed?.error?.code;
    return typeof code === "number" ? code : null;
  } catch {
    return null;
  }
}

/**
 * MCP Streamable HTTP transport.
 *
 * Modern (2026-07-28) mode is stateless: no `Mcp-Session-Id`, no DELETE teardown, and every POST
 * carries `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name`. Legacy mode keeps the session
 * lifecycle so pre-2026 servers keep working.
 */
export class StreamableHttpTransport implements McpTransport {
  readonly type = "streamable-http" as const;
  private readonly endpointUrl: URL;
  private readonly fetchImpl: typeof fetch;
  private handlers: McpTransportHandlers | null = null;
  private sessionId: string | null = null;
  /**
   * Defaults to the newest legacy revision: until `server/discover` proves the server is modern,
   * we must keep the session lifecycle and omit modern-only headers, otherwise a legacy server
   * could reject the probe or we would drop its session id.
   */
  private protocolVersion: string = LATEST_LEGACY_MCP_PROTOCOL_VERSION;
  private closed = false;
  private readonly openStreams = new Set<McpStreamHandle>();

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

  private get isModern(): boolean {
    return isModernProtocolVersion(this.protocolVersion);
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

  private async buildHeaders(
    overrideBearer?: string,
    message?: JsonRpcMessage,
    toolSchema?: Record<string, unknown>,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": this.protocolVersion,
    };

    if (this.isModern && message && "method" in message) {
      headers["mcp-method"] = encodeHeaderValue(message.method);
      if (MCP_NAME_FROM_PARAMS.has(message.method)) {
        const params = message.params ?? {};
        const rawName = typeof params.name === "string" ? params.name : params.uri;
        if (typeof rawName === "string") {
          headers["mcp-name"] = encodeHeaderValue(rawName);
        }
      }
    }

    if (this.isModern && message && "method" in message && message.method === "tools/call" && toolSchema) {
      Object.assign(headers, parameterHeaders(toolSchema, message.params?.arguments, this.options.serverId));
    }

    const baseHeaders = this.options.resolvedHeaders ?? this.options.config.headers;
    if (baseHeaders) {
      for (const [k, v] of Object.entries(baseHeaders)) {
        const key = k.toLowerCase();
        // Protocol-owned headers must not be overridable by user config: a mismatch between the
        // header and the body makes the server reject the request with -32020 HeaderMismatch.
        if (isProtocolHeader(key)) continue;
        headers[key] = v;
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
        const key = k.toLowerCase();
        if (!isProtocolHeader(key)) headers[key] = v;
      }
    }
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    return headers;
  }

  async send(message: JsonRpcMessage, signal?: AbortSignal, toolSchema?: Record<string, unknown>): Promise<void> {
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

    let res = await this.postOnce(message, await this.buildHeaders(usedToken, message, toolSchema), signal);

    // Bounded single 401 refresh + retry (strictly before any response body/delta is consumed).
    if (res.status === 401 && this.options.oauth && usedToken) {
      await cancelBodySafely(res);
      const refreshedToken = await this.options.oauth.coordinator.resolveAccessToken(
        this.options.oauth.config,
        { forceRefresh: true, rejectedToken: usedToken, signal },
      );
      res = await this.postOnce(message, await this.buildHeaders(refreshedToken, message, toolSchema), signal);
    }

    // Legacy only: 2026-07-28 removed protocol-level sessions entirely.
    if (!this.isModern) {
      const returnedSession = res.headers.get("mcp-session-id");
      if (returnedSession) {
        this.sessionId = returnedSession;
      }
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
      // A 4xx body can carry a modern JSON-RPC error. Surface it as a typed error instead of a
      // generic transport failure so session-level era detection can act on it.
      const body = await readBodyWithLimit(res, MAX_JSON_BODY_BYTES).catch(() => "");
      const rpcCode = extractRpcErrorCode(body);
      if (rpcCode === MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION) {
        throw new McpError({
          code: "unsupported_protocol_version",
          serverId: this.options.serverId,
          rpcCode,
          message: `MCP server '${this.options.serverId}' does not support protocol version '${this.protocolVersion}'`,
          retryable: false,
        });
      }
      if (rpcCode === MCP_ERROR_HEADER_MISMATCH) {
        throw new McpError({
          code: "header_mismatch",
          serverId: this.options.serverId,
          rpcCode,
          message: `MCP server '${this.options.serverId}' rejected request headers (HTTP ${res.status})`,
          retryable: false,
        });
      }
      if (rpcCode === MCP_ERROR_MISSING_CLIENT_CAPABILITY) {
        throw new McpError({
          code: "missing_client_capability",
          serverId: this.options.serverId,
          rpcCode,
          message: `MCP server '${this.options.serverId}' requires an unadvertised client capability`,
          retryable: false,
        });
      }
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
      let text: string;
      try {
        text = await readBodyWithLimit(res, MAX_JSON_BODY_BYTES);
      } catch (err) {
        if (err instanceof McpError) {
          throw new McpError({
            code: err.code,
            serverId: this.options.serverId,
            message: err.message,
            cause: err,
          });
        }
        throw err;
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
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

  /**
   * Opens a long-lived `subscriptions/listen` response stream. The POST is issued and the SSE
   * body is pumped in the background so ordinary requests are never blocked behind it.
   */
  async openStream(
    message: JsonRpcMessage,
    onMessage: (msg: JsonRpcMessage) => void,
    signal?: AbortSignal,
  ): Promise<McpStreamHandle> {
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
    const res = await this.postOnce(message, await this.buildHeaders(usedToken, message), signal);
    if (!res.ok) {
      const body = await readBodyWithLimit(res, MAX_JSON_BODY_BYTES).catch(() => "");
      throw new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: `MCP subscriptions/listen failed with HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
        retryable: res.status >= 500 || res.status === 429,
      });
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const handle: McpStreamHandle = {
      closed,
      close: async () => {
        signal?.removeEventListener("abort", onAbort);
        controller.abort();
        this.openStreams.delete(handle);
        resolveClosed();
      },
    };
    this.openStreams.add(handle);

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      // Server answered with a single JSON object: the subscription ended immediately.
      const text = await readBodyWithLimit(res, MAX_JSON_BODY_BYTES).catch(() => "");
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && (parsed as { jsonrpc?: unknown }).jsonrpc === "2.0") {
          onMessage(parsed as JsonRpcMessage);
        }
      } catch {
        // Ignore non-JSON body.
      }
      this.openStreams.delete(handle);
      resolveClosed();
      return handle;
    }

    // Pump in the background: closing the SSE stream is the HTTP cancellation signal.
    void readSseJsonRpcStream(res, onMessage, controller.signal, () => {
      this.openStreams.delete(handle);
      signal?.removeEventListener("abort", onAbort);
      resolveClosed();
    }).catch(() => {
      this.openStreams.delete(handle);
      signal?.removeEventListener("abort", onAbort);
      resolveClosed();
    });

    return handle;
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

    for (const stream of [...this.openStreams]) {
      await stream.close().catch(() => {});
    }
    this.openStreams.clear();

    // Legacy only: modern servers hold no protocol-level session, and spec-compliant ones
    // answer GET/DELETE with 405.
    if (sid && !this.isModern) {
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
