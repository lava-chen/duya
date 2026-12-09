import { McpError } from "./schema/errors.js";
import {
  JSONRPC_METHOD_NOT_FOUND,
  LATEST_LEGACY_MCP_PROTOCOL_VERSION,
  LATEST_MCP_PROTOCOL_VERSION,
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_LOG_LEVEL,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  META_SUBSCRIPTION_ID,
  MCP_ERROR_HEADER_MISMATCH,
  MCP_ERROR_MISSING_CLIENT_CAPABILITY,
  MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
  RESULT_TYPE_INPUT_REQUIRED,
  isKnownProtocolVersion,
  isModernProtocolVersion,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpCallToolResult,
  type McpClientCapabilities,
  type McpGetPromptResult,
  type McpImplementationInfo,
  type McpInitializeResult,
  type McpInputRequests,
  type McpInputResponses,
  type McpLogNotification,
  type McpProgressNotification,
  type McpPrompt,
  type McpResource,
  type McpResourceContent,
  type McpResourceTemplate,
  type McpRoot,
  type McpServerCapabilities,
  type McpServerDiscoverResult,
  type McpSubscriptionFilter,
  type McpTool,
} from "./schema/protocol.js";
import type { McpDiscoveredCatalog } from "./schema/config.js";
import type { McpLogger, McpStreamHandle, McpTransport } from "./transports/types.js";

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MAX_PAGINATION_PAGES = 50;
const MAX_PAGINATION_ITEMS = 2_000;
/** A server that keeps handing back a cursor would otherwise loop until the page cap. */
const MAX_PAGINATION_CURSOR_BYTES = 64 * 1024;
/** MRTR round cap: bounds a server that keeps asking for more input forever. */
const MAX_MRTR_ROUNDS = 8;
/**
 * Budget for the `server/discover` era probe. A legacy stdio server commonly ignores unknown
 * pre-`initialize` methods entirely, so this must be short enough that the subsequent handshake
 * still fits inside the startup timeout.
 */
const DISCOVER_PROBE_TIMEOUT_MS = 3_000;

export interface McpClientSessionOptions {
  serverId: string;
  transport: McpTransport;
  clientInfo?: McpImplementationInfo;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  getRoots?: () => Promise<McpRoot[]>;
  logger?: McpLogger;
  onToolsListChanged?: () => void;
  onResourcesListChanged?: () => void;
  onPromptsListChanged?: () => void;
  onLogMessage?: (log: McpLogNotification) => void;
  onDisconnect?: (reason: string) => void;
  /**
   * Extra client capabilities advertised on every modern request (2026-07-28).
   * `roots` is derived from `getRoots` and must not be set here.
   */
  clientCapabilities?: McpClientCapabilities;
  /**
   * Resolves server-requested inputs for MRTR `input_required` results. Returning `null` declines,
   * which surfaces as `input_required_unsatisfied` instead of an unbounded retry loop.
   */
  onInputRequired?: (
    requests: McpInputRequests,
    context: { serverId: string; method: string },
  ) => Promise<McpInputResponses | null>;
  /** Per-request log level for modern servers; legacy servers use `logging/setLevel` instead. */
  logLevel?: McpLogNotification["level"];
  /** Set false to skip the modern probe and always use the legacy `initialize` handshake. */
  preferModern?: boolean;
}

export interface CallToolOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** True when the tool is treated as side-effecting (disables post-dispatch retryability). */
  sideEffect?: boolean;
  onProgress?: (progress: McpProgressNotification) => void;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  progressToken?: string;
  sideEffect: boolean;
  dispatched: boolean;
  toolName?: string;
}

function isJsonRpcResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return "id" in msg && !("method" in msg);
}

function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return "id" in msg && "method" in msg;
}

function isJsonRpcNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return !("id" in msg) && "method" in msg;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Full MCP JSON-RPC 2.0 client session over any `McpTransport`.
 *
 * Dual-era: probes with `server/discover` and speaks modern (2026-07-28, stateless, per-request
 * `_meta`) when the server supports it, otherwise falls back to the legacy `initialize` handshake.
 */
export class McpClientSession {
  private nextId = 0;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly progressCallbacks = new Map<string, (p: McpProgressNotification) => void>();
  private readonly subscriptionHandlers = new Map<JsonRpcId, (note: JsonRpcNotification) => void>();
  private readonly openStreams = new Set<McpStreamHandle>();
  private readonly listedToolSchemas = new Map<string, McpTool["inputSchema"]>();
  private initialized = false;
  private closed = false;

  private _protocolVersion: string | null = null;
  private _serverInfo: McpImplementationInfo | null = null;
  private _capabilities: McpServerCapabilities = {};
  private _supportedVersions: string[] = [];
  private _cacheTtlMs: number | undefined;
  private _cacheScope: "public" | "private" | undefined;

  constructor(private readonly options: McpClientSessionOptions) {}

  get serverId(): string {
    return this.options.serverId;
  }

  get protocolVersion(): string | null {
    return this._protocolVersion;
  }

  get serverInfo(): McpImplementationInfo | null {
    return this._serverInfo;
  }

  get capabilities(): McpServerCapabilities {
    return this._capabilities;
  }

  /** True when the negotiated revision is modern (stateless, per-request `_meta`). */
  get isModern(): boolean {
    return this._protocolVersion !== null && isModernProtocolVersion(this._protocolVersion);
  }

  get isReady(): boolean {
    return this.initialized && !this.closed;
  }

  getStderrTail(): string | null {
    return this.options.transport.getStderrTail?.() ?? null;
  }

  private get clientInfo(): McpImplementationInfo {
    return this.options.clientInfo ?? { name: "duya-mcp", version: "0.1.0" };
  }

  private buildClientCapabilities(): McpClientCapabilities {
    const caps: McpClientCapabilities = { ...(this.options.clientCapabilities ?? {}) };
    if (this.options.getRoots) {
      caps.roots = { listChanged: true };
    }
    return caps;
  }

  async connect(signal?: AbortSignal): Promise<McpInitializeResult> {
    if (this.closed) {
      throw new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: "McpClientSession is closed",
      });
    }

    await this.options.transport.start(
      {
        onMessage: (msg) => this.handleMessage(msg),
        onError: (err) => {
          this.options.logger?.warn?.("MCP transport error", {
            serverId: this.options.serverId,
            error: err.message,
          });
        },
        onClose: (reason) => this.handleTransportClose(reason ?? "closed"),
      },
      signal,
    );

    if (this.options.preferModern !== false) {
      const modern = await this.tryConnectModern(signal);
      if (modern) {
        this.initialized = true;
        return modern;
      }
    }

    return this.connectLegacy(signal);
  }

  /**
   * Probes with `server/discover`. Returns `null` when the server is legacy, so the caller falls
   * back to `initialize`.
   *
   * A modern-only error code proves the server speaks modern MCP, so we must NOT fall back —
   * falling back there would let a spoofed/ambiguous error silently downgrade the connection.
   */
  private async tryConnectModern(signal?: AbortSignal): Promise<McpInitializeResult | null> {
    // The probe body declares the modern version in `_meta`, so the transport header must match it
    // or a modern server rejects the request with -32020 HeaderMismatch.
    this.options.transport.setProtocolVersion?.(LATEST_MCP_PROTOCOL_VERSION);

    let raw: unknown;
    try {
      raw = await this.request(
        "server/discover",
        {},
        {
          timeoutMs: Math.min(
            DISCOVER_PROBE_TIMEOUT_MS,
            this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
          ),
          signal,
          sideEffect: false,
          // Probe must carry modern metadata even though the version is not negotiated yet.
          forceModernMeta: true,
          silent: true,
        },
      );
    } catch (err) {
      if (
        err instanceof McpError &&
        (err.code === "unsupported_protocol_version" ||
          err.code === "header_mismatch" ||
          err.code === "missing_client_capability")
      ) {
        // Server is modern but rejected our version or headers: retrying with legacy
        // `initialize` would fail anyway, so surface the real error.
        throw err;
      }
      this.options.logger?.debug?.("MCP server/discover probe failed; falling back to initialize", {
        serverId: this.options.serverId,
        error: err instanceof Error ? err.message : String(err),
      });
      // Restore the legacy default so the handshake keeps its session lifecycle.
      this.options.transport.setProtocolVersion?.(LATEST_LEGACY_MCP_PROTOCOL_VERSION);
      return null;
    }

    const result = asRecord(raw) as McpServerDiscoverResult | null;
    if (!result) {
      this.options.transport.setProtocolVersion?.(LATEST_LEGACY_MCP_PROTOCOL_VERSION);
      return null;
    }

    const supported = Array.isArray(result.supportedVersions)
      ? result.supportedVersions.filter((v): v is string => typeof v === "string")
      : [];

    // An empty `supportedVersions` on a modern-shaped result means "no mutually usable version".
    if (supported.length === 0) {
      this.options.logger?.debug?.("MCP server/discover advertised no versions; assuming legacy", {
        serverId: this.options.serverId,
      });
      this.options.transport.setProtocolVersion?.(LATEST_LEGACY_MCP_PROTOCOL_VERSION);
      return null;
    }

    const selected = supported.find((v) => isModernProtocolVersion(v));
    if (!selected) {
      // Server is dual-era but only advertises legacy revisions: use the handshake.
      this.options.logger?.debug?.("MCP server advertises only legacy versions", {
        serverId: this.options.serverId,
        supportedVersions: supported,
      });
      this.options.transport.setProtocolVersion?.(LATEST_LEGACY_MCP_PROTOCOL_VERSION);
      return null;
    }

    this._protocolVersion = selected;
    this._supportedVersions = supported;
    this._capabilities = result.capabilities ?? {};
    this._cacheTtlMs = typeof result.ttlMs === "number" ? result.ttlMs : undefined;
    this._cacheScope =
      result.cacheScope === "public" || result.cacheScope === "private" ? result.cacheScope : undefined;

    const metaInfo = asRecord(result._meta)?.[META_SERVER_INFO];
    this._serverInfo = asRecord(metaInfo)
      ? (metaInfo as unknown as McpImplementationInfo)
      : { name: this.options.serverId, version: "unknown" };

    this.options.transport.setProtocolVersion?.(selected);

    return {
      protocolVersion: selected,
      capabilities: this._capabilities,
      serverInfo: this._serverInfo,
      ...(result.instructions ? { instructions: result.instructions } : {}),
    };
  }

  private async connectLegacy(signal?: AbortSignal): Promise<McpInitializeResult> {
    const clientCaps = this.buildClientCapabilities();

    const initResult = (await this.request("initialize", {
      protocolVersion: LATEST_LEGACY_MCP_PROTOCOL_VERSION,
      capabilities: clientCaps,
      clientInfo: this.clientInfo,
    }, {
      timeoutMs: this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      signal,
      sideEffect: false,
    })) as McpInitializeResult;

    if (!initResult || typeof initResult.protocolVersion !== "string") {
      throw new McpError({
        code: "protocol_error",
        serverId: this.options.serverId,
        message: "MCP server returned invalid initialize result",
      });
    }

    if (!isKnownProtocolVersion(initResult.protocolVersion)) {
      this.options.logger?.warn?.("MCP server negotiated unrecognized protocol version", {
        serverId: this.options.serverId,
        protocolVersion: initResult.protocolVersion,
      });
    }

    this._protocolVersion = initResult.protocolVersion;
    this._serverInfo = initResult.serverInfo ?? { name: this.options.serverId, version: "unknown" };
    this._capabilities = initResult.capabilities ?? {};
    this._supportedVersions = [initResult.protocolVersion];

    this.options.transport.setProtocolVersion?.(initResult.protocolVersion);

    // The handshake already succeeded, so a rejected notification must not fail the connection.
    try {
      await this.notify("notifications/initialized", {});
    } catch (err) {
      this.options.logger?.warn?.("MCP notifications/initialized was rejected", {
        serverId: this.options.serverId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.initialized = true;
    return initResult;
  }

  async discoverCatalog(signal?: AbortSignal): Promise<McpDiscoveredCatalog> {
    const tools = this._capabilities.tools ? await this.listAllTools(signal) : await this.tryListAllTools(signal);
    const resources = this._capabilities.resources ? await this.listAllResources(signal) : [];
    const resourceTemplates = this._capabilities.resources
      ? await this.tryListAllResourceTemplates(signal)
      : [];
    const prompts = this._capabilities.prompts ? await this.listAllPrompts(signal) : [];

    return {
      protocolVersion: this._protocolVersion ?? LATEST_MCP_PROTOCOL_VERSION,
      modern: this.isModern,
      serverInfo: this._serverInfo ?? { name: this.options.serverId, version: "unknown" },
      capabilities: this._capabilities,
      tools,
      resources,
      resourceTemplates,
      prompts,
      fetchedAtMs: Date.now(),
      ...(this._cacheTtlMs !== undefined ? { ttlMs: this._cacheTtlMs } : {}),
      ...(this._cacheScope ? { cacheScope: this._cacheScope } : {}),
      ...(this._supportedVersions.length > 0 ? { supportedVersions: this._supportedVersions } : {}),
    };
  }

  private async tryListAllTools(signal?: AbortSignal): Promise<McpTool[]> {
    try {
      return await this.listAllTools(signal);
    } catch {
      return [];
    }
  }

  private async tryListAllResourceTemplates(signal?: AbortSignal): Promise<McpResourceTemplate[]> {
    try {
      return await this.listAllResourceTemplates(signal);
    } catch {
      return [];
    }
  }

  async listAllTools(signal?: AbortSignal): Promise<McpTool[]> {
    const tools = await this.collectPaginated<McpTool>("tools/list", "tools", signal);
    this.listedToolSchemas.clear();
    for (const tool of tools) this.listedToolSchemas.set(tool.name, tool.inputSchema);
    return tools;
  }

  async listAllResources(signal?: AbortSignal): Promise<McpResource[]> {
    return this.collectPaginated<McpResource>("resources/list", "resources", signal);
  }

  async listAllResourceTemplates(signal?: AbortSignal): Promise<McpResourceTemplate[]> {
    return this.collectPaginated<McpResourceTemplate>(
      "resources/templates/list",
      "resourceTemplates",
      signal,
    );
  }

  async listAllPrompts(signal?: AbortSignal): Promise<McpPrompt[]> {
    return this.collectPaginated<McpPrompt>("prompts/list", "prompts", signal);
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<{ contents: McpResourceContent[] }> {
    const res = (await this.requestWithMrtr(
      "resources/read",
      { uri },
      { signal, sideEffect: false },
    )) as { contents?: McpResourceContent[] };
    return {
      contents: Array.isArray(res?.contents) ? res.contents : [],
    };
  }

  async getPrompt(
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<McpGetPromptResult> {
    const res = (await this.requestWithMrtr(
      "prompts/get",
      args ? { name, arguments: args } : { name },
      { signal, sideEffect: false },
    )) as McpGetPromptResult;
    return {
      ...(res?.description ? { description: res.description } : {}),
      messages: Array.isArray(res?.messages) ? res.messages : [],
    };
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    options: CallToolOptions = {},
  ): Promise<McpCallToolResult> {
    const progressToken = options.onProgress ? `prog_${++this.nextId}` : undefined;
    if (progressToken && options.onProgress) {
      this.progressCallbacks.set(progressToken, options.onProgress);
    }
    const params: Record<string, unknown> = {
      name: toolName,
      arguments: args,
      ...(progressToken ? { _meta: { progressToken } } : {}),
    };
    try {
      const res = (await this.requestWithMrtr("tools/call", params, {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        sideEffect: options.sideEffect ?? true,
        progressToken,
        toolName,
      })) as McpCallToolResult;
      return {
        content: Array.isArray(res?.content) ? res.content : [],
        ...(res?.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
        ...(res?.isError ? { isError: true } : {}),
      };
    } finally {
      if (progressToken) {
        this.progressCallbacks.delete(progressToken);
      }
    }
  }

  /**
   * @deprecated Removed from the core protocol in 2026-07-28. Kept for legacy servers only;
   * calling it against a modern server will fail with a method-not-found error.
   */
  async ping(signal?: AbortSignal): Promise<void> {
    if (this.isModern) {
      throw new McpError({
        code: "protocol_error",
        serverId: this.options.serverId,
        message: "ping was removed in MCP 2026-07-28",
      });
    }
    await this.request("ping", {}, { timeoutMs: 10_000, signal, sideEffect: false });
  }

  /**
   * Opens a `subscriptions/listen` stream (2026-07-28). Replaces the removed HTTP GET endpoint
   * and `resources/subscribe`. Returns a handle; closing it cancels the subscription.
   */
  async listen(
    filter: McpSubscriptionFilter,
    onNotification: (note: JsonRpcNotification) => void,
    signal?: AbortSignal,
  ): Promise<McpStreamHandle> {
    if (!this.isModern) {
      throw new McpError({
        code: "protocol_error",
        serverId: this.options.serverId,
        message: "subscriptions/listen requires MCP 2026-07-28",
      });
    }
    if (this.closed) {
      throw new McpError({
        code: "server_not_ready",
        serverId: this.options.serverId,
        message: `MCP session for '${this.options.serverId}' is closed`,
        retryable: true,
      });
    }

    const id = ++this.nextId;
    const params: Record<string, unknown> = {
      notifications: filter,
      _meta: this.buildRequestMeta(),
    };
    const msg: JsonRpcRequest = { jsonrpc: "2.0", id, method: "subscriptions/listen", params };

    this.subscriptionHandlers.set(id, onNotification);

    const transport = this.options.transport;
    if (transport.openStream) {
      const stream = await transport.openStream(msg, (m) => this.handleMessage(m), signal);
      this.openStreams.add(stream);
      return {
        closed: stream.closed,
        close: async () => {
          this.openStreams.delete(stream);
          this.subscriptionHandlers.delete(id);
          await stream.close();
        },
      };
    }

    // stdio / in-memory: notifications arrive on the shared channel tagged with subscriptionId.
    await transport.send(msg, signal);
    return {
      closed: Promise.resolve(),
      close: async () => {
        this.subscriptionHandlers.delete(id);
        if (!this.closed) {
          // No per-request stream to close, so cancellation must be explicit.
          void this.notify("notifications/cancelled", {
            requestId: id,
            reason: "subscription closed",
          }).catch(() => {});
        }
      },
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;

    for (const stream of [...this.openStreams]) {
      await stream.close().catch(() => {});
    }
    this.openStreams.clear();
    this.subscriptionHandlers.clear();

    this.rejectAllPending(
      new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: "MCP session closed",
        retryable: false,
      }),
    );
    await this.options.transport.close();
  }

  private async collectPaginated<T>(
    method: string,
    field: string,
    signal?: AbortSignal,
  ): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
      const resp = (await this.request(
        method,
        cursor ? { cursor } : {},
        { signal, sideEffect: false },
      )) as Record<string, unknown> | null;
      const batch = resp && Array.isArray(resp[field]) ? (resp[field] as T[]) : [];
      for (const item of batch) {
        items.push(item);
        if (items.length >= MAX_PAGINATION_ITEMS) {
          return items;
        }
      }
      const next = resp && typeof resp.nextCursor === "string" && resp.nextCursor ? resp.nextCursor : undefined;
      if (!next) break;
      if (Buffer.byteLength(next, "utf8") > MAX_PAGINATION_CURSOR_BYTES) {
        throw new McpError({
          code: "protocol_error",
          serverId: this.options.serverId,
          message: `MCP pagination cursor for '${method}' exceeded ${MAX_PAGINATION_CURSOR_BYTES} bytes`,
        });
      }
      // A server that repeats a cursor would otherwise spin until the page cap.
      if (seenCursors.has(next)) {
        throw new McpError({
          code: "protocol_error",
          serverId: this.options.serverId,
          message: `MCP server repeated pagination cursor for '${method}'`,
        });
      }
      seenCursors.add(next);
      cursor = next;
    }
    return items;
  }

  /**
   * Builds the per-request `_meta` block required by 2026-07-28. Returns `undefined` for legacy
   * servers, which must not receive modern metadata.
   */
  private buildRequestMeta(extra?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!this.isModern) return undefined;
    const meta: Record<string, unknown> = {
      [META_PROTOCOL_VERSION]: this._protocolVersion,
      [META_CLIENT_INFO]: this.clientInfo,
      [META_CLIENT_CAPABILITIES]: this.buildClientCapabilities(),
      ...(this.options.logLevel ? { [META_LOG_LEVEL]: this.options.logLevel } : {}),
      ...(extra ?? {}),
    };
    return meta;
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const meta = this.buildRequestMeta();
    const msg: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      params: meta ? { ...params, _meta: { ...(asRecord(params._meta) ?? {}), ...meta } } : params,
    };
    await this.options.transport.send(msg);
  }

  /**
   * Issues a request and drives the MRTR loop: an `input_required` result means the client must
   * gather inputs and retry the *original* request with a **new** JSON-RPC id.
   */
  private async requestWithMrtr(
    method: string,
    params: Record<string, unknown>,
    opts: {
      timeoutMs?: number;
      signal?: AbortSignal;
      sideEffect: boolean;
      progressToken?: string;
      toolName?: string;
    },
  ): Promise<unknown> {
    let currentParams = params;
    for (let round = 0; round < MAX_MRTR_ROUNDS; round++) {
      const raw = await this.request(method, currentParams, opts);
      const record = asRecord(raw);
      // Absent `resultType` MUST be treated as "complete" for pre-2026 servers.
      if (!record || record.resultType !== RESULT_TYPE_INPUT_REQUIRED) {
        return raw;
      }

      const inputRequests = (asRecord(record.inputRequests) ?? {}) as McpInputRequests;
      const requestState = typeof record.requestState === "string" ? record.requestState : undefined;

      let inputResponses: McpInputResponses = {};
      if (Object.keys(inputRequests).length > 0) {
        if (!this.options.onInputRequired) {
          throw new McpError({
            code: "input_required_unsatisfied",
            serverId: this.options.serverId,
            toolName: opts.toolName,
            message: `MCP server '${this.options.serverId}' requires input for '${method}' but no handler is configured`,
            retryable: false,
          });
        }
        const resolved = await this.options.onInputRequired(inputRequests, {
          serverId: this.options.serverId,
          method,
        });
        if (resolved === null) {
          throw new McpError({
            code: "input_required_unsatisfied",
            serverId: this.options.serverId,
            toolName: opts.toolName,
            message: `MCP input request for '${method}' was declined`,
            retryable: false,
          });
        }
        inputResponses = resolved;
      }

      // Retry carries the accumulated inputs and echoes `requestState` verbatim.
      const next: Record<string, unknown> = { ...params };
      if (Object.keys(inputResponses).length > 0) {
        next.inputResponses = inputResponses;
      }
      if (requestState !== undefined) {
        next.requestState = requestState;
      }
      currentParams = next;
    }

    throw new McpError({
      code: "input_required_unsatisfied",
      serverId: this.options.serverId,
      toolName: opts.toolName,
      message: `MCP request '${method}' exceeded ${MAX_MRTR_ROUNDS} input-required rounds`,
      retryable: false,
    });
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    opts: {
      timeoutMs?: number;
      signal?: AbortSignal;
      sideEffect: boolean;
      progressToken?: string;
      toolName?: string;
      /** The `server/discover` probe must carry modern metadata before a version is negotiated. */
      forceModernMeta?: boolean;
      /**
       * Suppress `notifications/cancelled` on abort/timeout. The era probe targets a method a
       * legacy server may not know at all, so telling it to cancel a request it never accepted
       * is meaningless and pollutes server-side state.
       */
      silent?: boolean;
    },
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new McpError({
          code: "server_not_ready",
          serverId: this.options.serverId,
          toolName: opts.toolName,
          message: `MCP session for '${this.options.serverId}' is closed`,
          retryable: true,
        }),
      );
    }
    if (opts.signal?.aborted) {
      return Promise.reject(
        new McpError({
          code: "cancelled",
          serverId: this.options.serverId,
          toolName: opts.toolName,
          message: "MCP request cancelled before dispatch",
          retryable: false,
        }),
      );
    }

    const id = ++this.nextId;
    const timeoutMs = opts.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    let finalParams = params;
    if (opts.forceModernMeta) {
      const meta: Record<string, unknown> = {
        [META_PROTOCOL_VERSION]: LATEST_MCP_PROTOCOL_VERSION,
        [META_CLIENT_INFO]: this.clientInfo,
        [META_CLIENT_CAPABILITIES]: this.buildClientCapabilities(),
        ...(asRecord(params._meta) ?? {}),
      };
      finalParams = { ...params, _meta: meta };
    } else {
      const meta = this.buildRequestMeta();
      if (meta) {
        // Caller-supplied `_meta` (e.g. progressToken) is preserved; reserved keys are ours.
        finalParams = { ...params, _meta: { ...(asRecord(params._meta) ?? {}), ...meta } };
      }
    }

    const msg: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params: finalParams,
    };

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        const entry = this.pending.get(id);
        if (entry?.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        opts.signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        const entry = this.pending.get(id);
        cleanup();
        if (entry?.dispatched && !opts.silent) {
          void this.notify("notifications/cancelled", {
            requestId: id,
            reason: "cancelled by caller",
          }).catch(() => {});
        }
        reject(
          new McpError({
            code: "cancelled",
            serverId: this.options.serverId,
            toolName: opts.toolName,
            message: `MCP request '${method}' cancelled`,
            retryable: false,
          }),
        );
      };

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        cleanup();
        if (entry?.dispatched && !opts.silent) {
          void this.notify("notifications/cancelled", {
            requestId: id,
            reason: "request timed out",
          }).catch(() => {});
        }
        // Strict side-effect safety: never mark a dispatched side-effecting call as retryable on timeout.
        const retryable = !opts.sideEffect;
        reject(
          new McpError({
            code: "timeout",
            serverId: this.options.serverId,
            toolName: opts.toolName,
            message: `MCP request '${method}' timed out after ${timeoutMs}ms`,
            retryable,
          }),
        );
      }, timeoutMs);
      timer.unref?.();

      const pendingEntry: PendingRequest = {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
        progressToken: opts.progressToken,
        sideEffect: opts.sideEffect,
        dispatched: false,
        toolName: opts.toolName,
      };
      this.pending.set(id, pendingEntry);
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      // Mark dispatched right before writing to transport so an ambiguous mid-write failure
      // on a side-effecting tool is conservatively treated as non-retryable.
      pendingEntry.dispatched = true;
      const toolSchema = method === "tools/call" && opts.toolName ? this.listedToolSchemas.get(opts.toolName) : undefined;
      void this.options.transport.send(msg, opts.signal, toolSchema).catch((err: unknown) => {
        if (!this.pending.has(id)) return;
        cleanup();
        if (err instanceof McpError) {
          const safeRetryable = opts.sideEffect ? false : err.retryable;
          reject(
            new McpError({
              code: err.code,
              serverId: this.options.serverId,
              toolName: opts.toolName,
              message: err.message,
              retryable: safeRetryable,
              rpcCode: err.rpcCode,
              rpcData: err.rpcData,
              cause: err,
            }),
          );
          return;
        }
        reject(
          new McpError({
            code: "transport_error",
            serverId: this.options.serverId,
            toolName: opts.toolName,
            message: err instanceof Error ? err.message : String(err),
            retryable: !opts.sideEffect,
            cause: err,
          }),
        );
      });
    });
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (isJsonRpcResponse(msg)) {
      if (msg.id == null) return;
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      if ("error" in msg) {
        pending.reject(this.toMcpError(msg.error, pending.toolName));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (isJsonRpcRequest(msg)) {
      void this.handleServerRequest(msg);
      return;
    }

    if (isJsonRpcNotification(msg)) {
      this.handleNotification(msg);
    }
  }

  /**
   * Maps a JSON-RPC error onto a typed `McpError`. Modern-only codes are preserved so callers can
   * distinguish "server is modern but rejected us" from a generic RPC failure.
   */
  private toMcpError(error: { code: number; message?: string; data?: unknown }, toolName?: string): McpError {
    const code = error.code;
    const base = {
      serverId: this.options.serverId,
      toolName,
      rpcCode: code,
      rpcData: error.data,
      message: error.message || `MCP JSON-RPC error (${code})`,
      retryable: false,
    };

    if (code === MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION) {
      return new McpError({ ...base, code: "unsupported_protocol_version" });
    }
    if (code === MCP_ERROR_HEADER_MISMATCH) {
      return new McpError({ ...base, code: "header_mismatch" });
    }
    if (code === MCP_ERROR_MISSING_CLIENT_CAPABILITY) {
      return new McpError({ ...base, code: "missing_client_capability" });
    }
    return new McpError({ ...base, code: "rpc_error" });
  }

  private async handleServerRequest(req: JsonRpcRequest): Promise<void> {
    // 2026-07-28 removed server-initiated requests entirely: servers MUST use MRTR instead.
    // Only legacy servers may still send these, so answer only when we are in legacy mode.
    try {
      if (this.isModern) {
        await this.options.transport.send({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: JSONRPC_METHOD_NOT_FOUND,
            message: `Server-initiated requests are not supported in MCP 2026-07-28: ${req.method}`,
          },
        });
        return;
      }
      if (req.method === "ping") {
        await this.options.transport.send({ jsonrpc: "2.0", id: req.id, result: {} });
        return;
      }
      if (req.method === "roots/list" && this.options.getRoots) {
        const roots = await this.options.getRoots();
        await this.options.transport.send({ jsonrpc: "2.0", id: req.id, result: { roots } });
        return;
      }
      await this.options.transport.send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: JSONRPC_METHOD_NOT_FOUND, message: `Method not supported: ${req.method}` },
      });
    } catch {
      // Ignore send failure during shutdown.
    }
  }

  private handleNotification(note: JsonRpcNotification): void {
    const params = note.params ?? {};

    // Subscription-scoped notifications carry the originating `subscriptions/listen` request id.
    const subscriptionId = asRecord(params._meta)?.[META_SUBSCRIPTION_ID];
    if (typeof subscriptionId === "string" || typeof subscriptionId === "number") {
      const handler = this.subscriptionHandlers.get(subscriptionId);
      if (handler) {
        handler(note);
        // Fall through: list_changed notifications still drive catalog refresh.
      }
    }

    switch (note.method) {
      case "notifications/progress": {
        const token = params.progressToken;
        if (typeof token === "string" || typeof token === "number") {
          const cb = this.progressCallbacks.get(String(token));
          if (cb && typeof params.progress === "number") {
            cb({
              progressToken: token,
              progress: params.progress,
              ...(typeof params.total === "number" ? { total: params.total } : {}),
              ...(typeof params.message === "string" ? { message: params.message } : {}),
            });
          }
        }
        break;
      }
      case "notifications/tools/list_changed":
        this.options.onToolsListChanged?.();
        break;
      case "notifications/resources/list_changed":
        this.options.onResourcesListChanged?.();
        break;
      case "notifications/prompts/list_changed":
        this.options.onPromptsListChanged?.();
        break;
      case "notifications/subscriptions/acknowledged":
        // Ordering guarantee is enforced by the server; nothing to do client-side.
        break;
      case "notifications/message": {
        const level =
          typeof params.level === "string"
            ? (params.level as McpLogNotification["level"])
            : "info";
        this.options.onLogMessage?.({
          level,
          ...(typeof params.logger === "string" ? { logger: params.logger } : {}),
          data: params.data,
        });
        break;
      }
    }
  }

  private handleTransportClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;
    this.rejectAllPending(
      new McpError({
        code: "transport_error",
        serverId: this.options.serverId,
        message: `MCP transport closed (${reason})`,
        retryable: false,
      }),
    );
    this.options.onDisconnect?.(reason);
  }

  private rejectAllPending(fallbackErr: McpError): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      const err = new McpError({
        code: fallbackErr.code,
        serverId: this.options.serverId,
        toolName: entry.toolName,
        message: fallbackErr.message,
        // Never mark a dispatched side-effecting call retryable on unexpected disconnect.
        retryable: entry.sideEffect && entry.dispatched ? false : !entry.sideEffect,
      });
      entry.reject(err);
    }
    this.pending.clear();
    this.progressCallbacks.clear();
  }
}
