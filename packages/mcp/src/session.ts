import { McpError } from "./schema/errors.js";
import {
  LATEST_MCP_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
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
  type McpLogNotification,
  type McpProgressNotification,
  type McpPrompt,
  type McpResource,
  type McpResourceContent,
  type McpResourceTemplate,
  type McpRoot,
  type McpServerCapabilities,
  type McpTool,
} from "./schema/protocol.js";
import type { McpDiscoveredCatalog } from "./schema/config.js";
import type { McpLogger, McpTransport } from "./transports/types.js";
import { StreamableHttpTransport } from "./transports/streamable-http.js";

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MAX_PAGINATION_PAGES = 50;
const MAX_PAGINATION_ITEMS = 2_000;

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

/**
 * Full MCP JSON-RPC 2.0 client session over any `McpTransport`.
 */
export class McpClientSession {
  private nextId = 0;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly progressCallbacks = new Map<string, (p: McpProgressNotification) => void>();
  private initialized = false;
  private closed = false;

  private _protocolVersion: string | null = null;
  private _serverInfo: McpImplementationInfo | null = null;
  private _capabilities: McpServerCapabilities = {};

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

  get isReady(): boolean {
    return this.initialized && !this.closed;
  }

  getStderrTail(): string | null {
    return this.options.transport.getStderrTail?.() ?? null;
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

    const clientCaps: McpClientCapabilities = {};
    if (this.options.getRoots) {
      clientCaps.roots = { listChanged: true };
    }

    const initResult = (await this.request("initialize", {
      protocolVersion: LATEST_MCP_PROTOCOL_VERSION,
      capabilities: clientCaps,
      clientInfo: this.options.clientInfo ?? { name: "duya-mcp", version: "0.1.0" },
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

    if (
      !MCP_PROTOCOL_VERSIONS.includes(
        initResult.protocolVersion as (typeof MCP_PROTOCOL_VERSIONS)[number],
      )
    ) {
      this.options.logger?.warn?.("MCP server negotiated unrecognized protocol version", {
        serverId: this.options.serverId,
        protocolVersion: initResult.protocolVersion,
      });
    }

    this._protocolVersion = initResult.protocolVersion;
    this._serverInfo = initResult.serverInfo ?? { name: this.options.serverId, version: "unknown" };
    this._capabilities = initResult.capabilities ?? {};

    if (this.options.transport instanceof StreamableHttpTransport) {
      this.options.transport.setProtocolVersion(initResult.protocolVersion);
    }

    await this.notify("notifications/initialized", {});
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
      serverInfo: this._serverInfo ?? { name: this.options.serverId, version: "unknown" },
      capabilities: this._capabilities,
      tools,
      resources,
      resourceTemplates,
      prompts,
      fetchedAtMs: Date.now(),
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
    return this.collectPaginated<McpTool>("tools/list", "tools", signal);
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
    const res = (await this.request(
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
    const res = (await this.request(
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
      const res = (await this.request("tools/call", params, {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        sideEffect: options.sideEffect ?? true,
        progressToken,
        toolName,
      })) as McpCallToolResult;
      return {
        content: Array.isArray(res?.content) ? res.content : [],
        ...(res?.structuredContent ? { structuredContent: res.structuredContent } : {}),
        ...(res?.isError ? { isError: true } : {}),
      };
    } finally {
      if (progressToken) {
        this.progressCallbacks.delete(progressToken);
      }
    }
  }

  async ping(signal?: AbortSignal): Promise<void> {
    await this.request("ping", {}, { timeoutMs: 10_000, signal, sideEffect: false });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;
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
      cursor = next;
    }
    return items;
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const msg: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      params,
    };
    await this.options.transport.send(msg);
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
    const msg: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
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
        if (entry?.dispatched) {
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
        if (entry?.dispatched) {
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
      void this.options.transport.send(msg, opts.signal).catch((err: unknown) => {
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
        pending.reject(
          new McpError({
            code: "rpc_error",
            serverId: this.options.serverId,
            toolName: pending.toolName,
            rpcCode: msg.error.code,
            message: msg.error.message || `MCP JSON-RPC error (${msg.error.code})`,
            retryable: false,
          }),
        );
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

  private async handleServerRequest(req: JsonRpcRequest): Promise<void> {
    try {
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
        error: { code: -32601, message: `Method not supported: ${req.method}` },
      });
    } catch {
      // Ignore send failure during shutdown.
    }
  }

  private handleNotification(note: JsonRpcNotification): void {
    const params = note.params ?? {};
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
