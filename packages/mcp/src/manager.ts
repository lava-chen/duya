import { randomBytes } from "node:crypto";
import {
  computeServerTrustFingerprint,
  originPrecedence,
  requiresWorkspaceTrust,
  type McpDiscoveredCatalog,
  type McpServerConfig,
  type McpServerOrigin,
  type McpServerSnapshot,
  type McpServerState,
  type McpStartupPolicy,
  type McpTransportConfig,
} from "./schema/config.js";
import { McpError, type McpIssue } from "./schema/errors.js";
import type {
  McpCallToolResult,
  McpGetPromptResult,
  McpLogNotification,
  McpProgressNotification,
  McpPrompt,
  McpResource,
  McpResourceContent,
  McpResourceTemplate,
  McpRoot,
  McpTool,
} from "./schema/protocol.js";
import { assertValidServerId } from "./schema/uri.js";
import { McpClientSession } from "./session.js";
import { StdioTransport } from "./transports/stdio.js";
import { StreamableHttpTransport, type StreamableHttpTransportOptions } from "./transports/streamable-http.js";
import type { McpLogger, McpTransport } from "./transports/types.js";

export interface McpInMemoryTransportSpec {
  type: "in-memory";
  createTransport: () => McpTransport;
}

export type McpRuntimeTransportSpec = McpTransportConfig | McpInMemoryTransportSpec;

export interface McpRuntimeServerSpec extends Omit<McpServerConfig, "transport"> {
  transport: McpRuntimeTransportSpec;
}

export interface McpTrustStore {
  isTrusted(fingerprint: string): boolean | Promise<boolean>;
  trust(fingerprint: string): void | Promise<void>;
  revoke?(fingerprint: string): void | Promise<void>;
}

export interface McpDescriptorCache {
  get(serverId: string): McpDiscoveredCatalog | null | Promise<McpDiscoveredCatalog | null>;
  set(serverId: string, catalog: McpDiscoveredCatalog): void | Promise<void>;
  delete?(serverId: string): void | Promise<void>;
}

export interface McpSecretResolver {
  resolve(
    secretName: string,
    context: { serverId: string; origin: McpServerOrigin },
  ): Promise<string | null>;
}

export type McpManagerEvent =
  | { type: "server_state_changed"; serverId: string; state: McpServerState; snapshot: McpServerSnapshot }
  | { type: "catalog_changed"; serverId: string; catalog: McpDiscoveredCatalog }
  | { type: "server_removed"; serverId: string }
  | { type: "log_message"; serverId: string; log: McpLogNotification };

export interface McpManagerOptions {
  /** Set by the trusted Host when it cannot run local MCP commands in isolation. */
  allowStdio?: boolean;
  /** Trusted Host implementation. Opted-in isolation must never fall back to a direct spawn. */
  isolatedStdio?: (spec: McpRuntimeServerSpec, signal?: AbortSignal) => Promise<McpTransport>;
  trustStore?: McpTrustStore;
  descriptorCache?: McpDescriptorCache;
  secretResolver?: McpSecretResolver;
  getRoots?: () => Promise<McpRoot[]>;
  fetchImpl?: typeof fetch;
  oauthFor?: (spec: McpRuntimeServerSpec) => StreamableHttpTransportOptions["oauth"];
  /** Trusted Host policy invoked immediately before a tool request leaves the process. */
  beforeToolCall?: (call: { serverId: string; toolName: string; args: Readonly<Record<string, unknown>>; signal?: AbortSignal }) => Promise<void>;
  logger?: McpLogger;
  maxReconnectAttempts?: number;
  baseReconnectDelayMs?: number;
}

const SECRET_PREFIX = "secret://";
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const DEFAULT_BASE_RECONNECT_DELAY_MS = 1_000;
const CATALOG_REFRESH_DEBOUNCE_MS = 150;

/** Simple in-memory trust store (default when Host does not inject a persistent store). */
export class InMemoryTrustStore implements McpTrustStore {
  private readonly trusted = new Set<string>();
  isTrusted(fingerprint: string): boolean {
    return this.trusted.has(fingerprint);
  }
  trust(fingerprint: string): void {
    this.trusted.add(fingerprint);
  }
  revoke(fingerprint: string): void {
    this.trusted.delete(fingerprint);
  }
}

function summarizeEndpoint(transport: McpRuntimeTransportSpec): string {
  if (transport.type === "stdio") {
    const argCount = transport.args?.length ?? 0;
    return argCount > 0 ? `${transport.command} (${argCount} args)` : transport.command;
  }
  if (transport.type === "streamable-http") {
    try {
      const u = new URL(transport.url);
      return `${u.origin}${u.pathname}`;
    } catch {
      return "<invalid-url>";
    }
  }
  return "in-memory";
}

function specsEqual(a: McpRuntimeServerSpec, b: McpRuntimeServerSpec): boolean {
  if (a.transport.type === "in-memory" || b.transport.type === "in-memory") {
    return a === b;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

interface ManagedServerEntry {
  catalogRequest?: object;
  toolBindings: Map<string, { signature: string; binding: string }>;
  spec: McpRuntimeServerSpec;
  state: McpServerState;
  trustFingerprint: string | null;
  session: McpClientSession | null;
  catalog: McpDiscoveredCatalog | null;
  connectPromise: Promise<McpClientSession> | null;
  lastError: string | null;
  updatedAtMs: number;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  inflightCalls: number;
  disposed: boolean;
}

/**
 * Central multi-source MCP server supervisor & registry.
 *
 * Designed for direct use by `@duya/client/host`, Desktop Main, CLI, and the upcoming Plugin subsystem.
 */
export class McpManager {
  private readonly trustStore: McpTrustStore;
  private readonly sources = new Map<string, McpRuntimeServerSpec[]>();
  private readonly servers = new Map<string, ManagedServerEntry>();
  private readonly issues: McpIssue[] = [];
  private readonly listeners = new Set<(event: McpManagerEvent) => void>();
  private closed = false;

  constructor(private readonly options: McpManagerOptions = {}) {
    this.trustStore = options.trustStore ?? new InMemoryTrustStore();
  }

  subscribe(listener: (event: McpManagerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: McpManagerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never allow a listener exception to break supervision.
      }
    }
  }

  /**
   * Atomically replaces all MCP server specs contributed by `sourceKey`
   * (e.g. `"user"`, `"workspace:/repo"`, `"plugin:linear"`).
   */
  async replaceSource(
    sourceKey: string,
    specs: ReadonlyArray<McpRuntimeServerSpec>,
  ): Promise<void> {
    if (this.closed) return;
    const valid: McpRuntimeServerSpec[] = [];
    const sourceIssues: McpIssue[] = [];

    for (const spec of specs) {
      try {
        assertValidServerId(spec.id);
        if (spec.transport.type === "stdio" &&
            (spec.transport.workspaceIsolation !== undefined
              ? !this.options.isolatedStdio : this.options.allowStdio === false)) {
          throw new Error("Local stdio MCP is disabled by this Host's isolation policy.");
        }
        valid.push(spec.transport.type === "stdio" && spec.transport.workspaceIsolation !== undefined
          ? { ...spec, connectorToolMode: "read-only", restrictToTools: ["codegraph_explore"],
            trustReadOnlyHints: false, trustIdempotentHints: false }
          : spec);
      } catch (err) {
        sourceIssues.push({
          code: "invalid_server_config",
          severity: "error",
          serverId: spec.id || "<empty>",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.sources.set(sourceKey, valid);
    await this.reconcile(sourceIssues);
  }

  /**
   * Removes all MCP servers contributed by `sourceKey` (e.g. on plugin disable/uninstall).
   */
  async removeSource(sourceKey: string): Promise<void> {
    if (!this.sources.delete(sourceKey)) return;
    await this.reconcile([]);
  }

  /** Convenience helper for registering/updating a single server under its origin key. */
  async upsertServer(spec: McpRuntimeServerSpec): Promise<void> {
    const key = `single:${spec.id}`;
    await this.replaceSource(key, [spec]);
  }

  /** Convenience helper for removing a single server registered via `upsertServer`. */
  async removeServer(serverId: string): Promise<void> {
    await this.removeSource(`single:${serverId}`);
  }

  /**
   * Approves a workspace-origin server in `untrusted` state, persists its trust fingerprint,
   * and initiates connection.
   */
  async approveServer(serverId: string): Promise<McpServerSnapshot> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new McpError({
        code: "server_not_found",
        serverId,
        message: `Unknown MCP server '${serverId}'`,
      });
    }
    if (entry.trustFingerprint) {
      await this.trustStore.trust(entry.trustFingerprint);
    }
    this.removeIssuesFor(serverId, "workspace_untrusted");
    if (entry.spec.enabled && entry.state === "untrusted") {
      this.setState(entry, "stopped");
      await this.activateEntry(entry);
    }
    return this.toSnapshot(entry);
  }

  getIssues(): readonly McpIssue[] {
    return [...this.issues];
  }

  getSnapshot(serverId: string): McpServerSnapshot | null {
    const entry = this.servers.get(serverId);
    return entry ? this.toSnapshot(entry) : null;
  }

  getSnapshots(filter?: { originKind?: McpServerOrigin["kind"]; pluginId?: string }): McpServerSnapshot[] {
    const out: McpServerSnapshot[] = [];
    for (const entry of this.servers.values()) {
      if (filter?.originKind && entry.spec.origin.kind !== filter.originKind) continue;
      if (
        filter?.pluginId &&
        (entry.spec.origin.kind !== "plugin" || entry.spec.origin.pluginId !== filter.pluginId)
      ) {
        continue;
      }
      out.push(this.toSnapshot(entry));
    }
    return out;
  }

  getCatalog(serverId: string): McpDiscoveredCatalog | null {
    return this.servers.get(serverId)?.catalog ?? null;
  }

  getServerSpec(serverId: string): McpRuntimeServerSpec | null {
    return this.servers.get(serverId)?.spec ?? null;
  }

  /** Identifies the current mount instance and tool definition, without exposing configuration. */
  getToolBinding(serverId: string, toolName: string): string | null {
    const entry = this.servers.get(serverId);
    if (!entry || entry.disposed || !entry.spec.enabled) return null;
    return entry.toolBindings.get(toolName)?.binding ?? null;
  }

  isToolSideEffect(serverId: string, toolName: string): boolean {
    const entry = this.servers.get(serverId);
    if (!entry) return true;
    if (!entry.spec.trustReadOnlyHints) return true;
    const tool = entry.catalog?.tools.find((t) => t.name === toolName);
    return tool?.annotations?.readOnlyHint !== true;
  }

  isToolIdempotent(serverId: string, toolName: string): boolean {
    if (!this.isToolSideEffect(serverId, toolName)) return true;
    const entry = this.servers.get(serverId);
    if (!entry || !entry.spec.trustIdempotentHints) return false;
    const tool = entry.catalog?.tools.find((t) => t.name === toolName);
    return tool?.annotations?.idempotentHint === true;
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onProgress?: (progress: McpProgressNotification) => void;
      expectedBinding?: string;
    } = {},
  ): Promise<McpCallToolResult> {
    const entry = this.requireEnabledEntry(serverId);
    if (entry.spec.restrictToTools && !entry.spec.restrictToTools.includes(toolName)) {
      throw new McpError({ code: "tool_not_found", serverId, toolName, message: "MCP tool is not enabled for this connector." });
    }
    const assertBinding = () => {
      if (opts.expectedBinding !== undefined && (
        this.servers.get(serverId) !== entry || this.getToolBinding(serverId, toolName) !== opts.expectedBinding
      )) {
        throw new McpError({
          code: "tool_not_found",
          serverId, toolName,
          message: "MCP tool binding changed; search again before calling it.",
        });
      }
    };
    assertBinding();
    const session = await this.ensureConnectedSession(entry, opts.signal);
    // Lazy connection can refresh the catalog or race a server replacement.
    assertBinding();
    const sideEffect = this.isToolSideEffect(serverId, toolName);
    const timeoutMs =
      opts.timeoutMs ??
      entry.spec.toolTimeoutsMs?.[toolName] ??
      entry.spec.requestTimeoutMs;

    entry.inflightCalls++;
    this.clearIdleTimer(entry);
    try {
      await this.options.beforeToolCall?.({ serverId, toolName, args, signal: opts.signal });
      opts.signal?.throwIfAborted();
      assertBinding();
      if (this.servers.get(serverId) !== entry || entry.session !== session || entry.disposed || !entry.spec.enabled) {
        throw new McpError({ code: "cancelled", serverId, toolName, message: "The MCP connection changed while authorizing the request." });
      }
      return await session.callTool(toolName, args, {
        timeoutMs,
        signal: opts.signal,
        sideEffect,
        onProgress: opts.onProgress,
      });
    } catch (error) {
      // A resource-specific 403 need not invalidate an account; a confirmed 401 does.
      if ((entry.spec.readinessProbeTool || entry.spec.connectorToolMode) && error instanceof McpError && error.code === "auth_required" &&
          this.servers.get(serverId) === entry && entry.session === session) {
        entry.lastError = "MCP account authentication required.";
        await this.teardownSession(entry);
        this.setState(entry, "failed");
      }
      throw error;
    } finally {
      entry.inflightCalls = Math.max(0, entry.inflightCalls - 1);
      this.scheduleIdleParkIfEligible(entry);
    }
  }

  async listResources(serverId: string, signal?: AbortSignal): Promise<McpResource[]> {
    const entry = this.requireEnabledEntry(serverId);
    if (entry.spec.restrictToTools || entry.spec.connectorToolMode) return [];
    const session = await this.ensureConnectedSession(entry, signal);
    entry.inflightCalls++;
    this.clearIdleTimer(entry);
    try {
      return await session.listAllResources(signal);
    } finally {
      entry.inflightCalls = Math.max(0, entry.inflightCalls - 1);
      this.scheduleIdleParkIfEligible(entry);
    }
  }

  async listResourceTemplates(serverId: string, signal?: AbortSignal): Promise<McpResourceTemplate[]> {
    const entry = this.requireEnabledEntry(serverId);
    if (entry.spec.restrictToTools || entry.spec.connectorToolMode) return [];
    const session = await this.ensureConnectedSession(entry, signal);
    entry.inflightCalls++;
    this.clearIdleTimer(entry);
    try {
      return await session.listAllResourceTemplates(signal);
    } finally {
      entry.inflightCalls = Math.max(0, entry.inflightCalls - 1);
      this.scheduleIdleParkIfEligible(entry);
    }
  }

  async readResource(
    serverId: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<{ contents: McpResourceContent[] }> {
    const entry = this.requireEnabledEntry(serverId);
    if (entry.spec.restrictToTools || entry.spec.connectorToolMode) throw new McpError({ code: "server_not_ready", serverId, message: "This connector only exposes tools." });
    const session = await this.ensureConnectedSession(entry, signal);
    entry.inflightCalls++;
    this.clearIdleTimer(entry);
    try {
      return await session.readResource(uri, signal);
    } finally {
      entry.inflightCalls = Math.max(0, entry.inflightCalls - 1);
      this.scheduleIdleParkIfEligible(entry);
    }
  }

  async listPrompts(serverId: string, signal?: AbortSignal): Promise<McpPrompt[]> {
    const entry = this.requireEnabledEntry(serverId);
    if (entry.spec.restrictToTools || entry.spec.connectorToolMode) return [];
    const session = await this.ensureConnectedSession(entry, signal);
    entry.inflightCalls++;
    this.clearIdleTimer(entry);
    try {
      return await session.listAllPrompts(signal);
    } finally {
      entry.inflightCalls = Math.max(0, entry.inflightCalls - 1);
      this.scheduleIdleParkIfEligible(entry);
    }
  }

  async getPrompt(
    serverId: string,
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<McpGetPromptResult> {
    const entry = this.requireEnabledEntry(serverId);
    if (entry.spec.restrictToTools || entry.spec.connectorToolMode) throw new McpError({ code: "server_not_ready", serverId, message: "This connector only exposes tools." });
    const session = await this.ensureConnectedSession(entry, signal);
    entry.inflightCalls++;
    this.clearIdleTimer(entry);
    try {
      return await session.getPrompt(name, args, signal);
    } finally {
      entry.inflightCalls = Math.max(0, entry.inflightCalls - 1);
      this.scheduleIdleParkIfEligible(entry);
    }
  }

  async reconnect(serverId: string): Promise<McpServerSnapshot> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new McpError({
        code: "server_not_found",
        serverId,
        message: `Unknown MCP server '${serverId}'`,
      });
    }
    await this.teardownSession(entry);
    entry.reconnectAttempts = 0;
    if (entry.spec.enabled) {
      await this.activateEntry(entry, true);
    }
    return this.toSnapshot(entry);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const entries = [...this.servers.values()];
    this.servers.clear();
    this.sources.clear();
    await Promise.all(entries.map((entry) => this.disposeEntry(entry, false)));
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // Internal Reconciliation & Supervision
  // -------------------------------------------------------------------------

  private async reconcile(extraIssues: McpIssue[]): Promise<void> {
    // Merge all sources by canonical server ID using deterministic precedence.
    const winners = new Map<string, McpRuntimeServerSpec>();
    const nextIssues: McpIssue[] = [...extraIssues];

    for (const specs of this.sources.values()) {
      for (const spec of specs) {
        const existing = winners.get(spec.id);
        if (!existing) {
          winners.set(spec.id, spec);
          continue;
        }
        const newPrec = originPrecedence(spec.origin);
        const curPrec = originPrecedence(existing.origin);
        if (newPrec > curPrec) {
          nextIssues.push({
            code: "server_shadowed",
            severity: "warning",
            serverId: spec.id,
            message: `MCP server '${spec.id}' from ${existing.origin.kind} shadowed by ${spec.origin.kind}`,
          });
          winners.set(spec.id, spec);
        } else {
          nextIssues.push({
            code: "server_shadowed",
            severity: "warning",
            serverId: spec.id,
            message: `MCP server '${spec.id}' from ${spec.origin.kind} shadowed by ${existing.origin.kind}`,
          });
        }
      }
    }

    // Preserve active runtime issues for surviving servers.
    const survivingIds = new Set(winners.keys());
    for (const old of this.issues) {
      if (
        survivingIds.has(old.serverId) &&
        old.code !== "server_shadowed" &&
        old.code !== "invalid_server_config"
      ) {
        nextIssues.push(old);
      }
    }
    this.issues.length = 0;
    this.issues.push(...nextIssues);

    // 1. Remove deleted servers.
    for (const [id, entry] of [...this.servers.entries()]) {
      if (!winners.has(id)) {
        this.servers.delete(id);
        await this.disposeEntry(entry, true);
      }
    }

    // 2. Add or update surviving servers.
    const activations: Promise<void>[] = [];
    for (const [id, spec] of winners.entries()) {
      const existing = this.servers.get(id);
      if (existing && specsEqual(existing.spec, spec)) {
        continue;
      }
      if (existing) {
        await this.disposeEntry(existing, false);
      }
      const trustFingerprint = computeServerTrustFingerprint(id, spec.origin, spec.transport);
      const entry: ManagedServerEntry = {
        toolBindings: new Map(),
        spec,
        state: "stopped",
        trustFingerprint,
        session: null,
        catalog: null,
        connectPromise: null,
        lastError: null,
        updatedAtMs: Date.now(),
        reconnectAttempts: 0,
        reconnectTimer: null,
        idleTimer: null,
        refreshTimer: null,
        inflightCalls: 0,
        disposed: false,
      };
      this.servers.set(id, entry);
      if (spec.enabled) {
        activations.push(this.activateEntry(entry));
      } else {
        this.setState(entry, "stopped");
      }
    }

    await Promise.all(activations);
  }

  private async activateEntry(entry: ManagedServerEntry, forceConnect = false): Promise<void> {
    if (entry.disposed || this.closed) return;

    // Workspace Trust Gate: never spawn or connect an untrusted workspace server.
    if (requiresWorkspaceTrust(entry.spec.origin, entry.spec.transport) && entry.trustFingerprint) {
      const trusted = await this.trustStore.isTrusted(entry.trustFingerprint);
      if (!trusted) {
        this.setState(entry, "untrusted");
        this.pushUniqueIssue({
          code: "workspace_untrusted",
          severity: "warning",
          serverId: entry.spec.id,
          message: `Workspace MCP server '${entry.spec.id}' requires explicit user trust before starting`,
          details: {
            endpointSummary: summarizeEndpoint(entry.spec.transport),
            trustFingerprint: entry.trustFingerprint,
          },
        });
        return;
      }
    }

    const startupPolicy: McpStartupPolicy = entry.spec.startupPolicy ?? "eager";
    if (!forceConnect && !entry.spec.readinessProbeTool && startupPolicy === "on-demand" && this.options.descriptorCache) {
      const cached = await this.options.descriptorCache.get(entry.spec.id);
      if (cached) {
        const catalog = this.setCatalog(entry, cached);
        this.setState(entry, "idle");
        this.emit({ type: "catalog_changed", serverId: entry.spec.id, catalog });
        return;
      }
    }

    // Either eager, forceConnect, or uncached on-demand (connect once to populate descriptors, avoiding deadlock).
    try {
      await this.ensureConnectedSession(entry);
      this.scheduleIdleParkIfEligible(entry);
    } catch {
      // Error state and issue already recorded inside ensureConnectedSession.
    }
  }

  private async ensureConnectedSession(
    entry: ManagedServerEntry,
    signal?: AbortSignal,
  ): Promise<McpClientSession> {
    if (entry.state === "untrusted") {
      throw new McpError({
        code: "workspace_untrusted",
        serverId: entry.spec.id,
        message: `Workspace MCP server '${entry.spec.id}' is untrusted and requires user approval`,
        retryable: false,
      });
    }
    if (entry.session?.isReady) {
      return entry.session;
    }
    if (entry.connectPromise) {
      return entry.connectPromise;
    }

    const connectTask = (async (): Promise<McpClientSession> => {
      this.clearReconnectTimer(entry);
      this.setState(entry, "connecting");

      const transport = await this.createTransport(entry.spec, signal);
      const session = new McpClientSession({
        serverId: entry.spec.id,
        transport,
        startupTimeoutMs: entry.spec.startupTimeoutMs ??
          (entry.spec.transport.type === "stdio" && entry.spec.transport.workspaceIsolation !== undefined ? 60_000 : undefined),
        requestTimeoutMs: entry.spec.requestTimeoutMs,
        getRoots: this.options.getRoots,
        logger: this.options.logger,
        onToolsListChanged: () => this.scheduleCatalogRefresh(entry),
        onResourcesListChanged: () => this.scheduleCatalogRefresh(entry),
        onPromptsListChanged: () => this.scheduleCatalogRefresh(entry),
        onLogMessage: (log) => {
          this.emit({ type: "log_message", serverId: entry.spec.id, log });
        },
        onDisconnect: (reason) => {
          if (entry.disposed || this.closed || entry.session !== session) return;
          entry.session = null;
          if (entry.state === "idle") return;
          entry.lastError = `Disconnected: ${reason}`;
          this.scheduleReconnect(entry);
        },
      });

      this.setState(entry, "initializing");
      let catalog: McpDiscoveredCatalog;
      try {
        await session.connect(signal);
        const discovered = await session.discoverCatalog(signal);
        const probe = entry.spec.readinessProbeTool;
        if (probe) {
          if ((entry.spec.restrictToTools && !entry.spec.restrictToTools.includes(probe)) ||
              !discovered.tools.some(tool => tool.name === probe)) {
            throw new McpError({ code: "server_not_ready", serverId: entry.spec.id, message: "The connection check tool is unavailable." });
          }
          const result = await session.callTool(probe, {}, { signal, sideEffect: true, timeoutMs: entry.spec.startupTimeoutMs });
          if (result.isError) throw new McpError({ code: "auth_failed", serverId: entry.spec.id,
            message: "MCP account authorization check failed." });
        }
        if (entry.disposed || this.closed) {
          throw new McpError({ code: "cancelled", serverId: entry.spec.id, message: "MCP server disposed during connect" });
        }
        catalog = this.setCatalog(entry, discovered);
      } catch (error) {
        await session.close().catch(() => {});
        throw error;
      }
      entry.session = session;
      entry.lastError = null;
      entry.reconnectAttempts = 0;
      this.removeIssuesFor(entry.spec.id, "connect_failed");

      if (this.options.descriptorCache) {
        await this.options.descriptorCache.set(entry.spec.id, catalog);
      }

      this.setState(entry, "ready");
      this.emit({ type: "catalog_changed", serverId: entry.spec.id, catalog });
      return session;
    })();

    entry.connectPromise = connectTask;
    try {
      return await connectTask;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entry.lastError = msg;
      this.setState(entry, "failed");
      this.pushUniqueIssue({
        code: "connect_failed",
        severity: "error",
        serverId: entry.spec.id,
        message: msg,
      });
      throw err;
    } finally {
      if (entry.connectPromise === connectTask) {
        entry.connectPromise = null;
      }
    }
  }

  private async createTransport(spec: McpRuntimeServerSpec, signal?: AbortSignal): Promise<McpTransport> {
    if (spec.transport.type === "in-memory") {
      return spec.transport.createTransport();
    }
    if (spec.transport.type === "stdio") {
      if (spec.transport.workspaceIsolation !== undefined) {
        if (!this.options.isolatedStdio) throw new Error("This Host does not support workspace-isolated MCP.");
        return this.options.isolatedStdio(spec, signal);
      }
      if (this.options.allowStdio === false) {
        throw new McpError({ code: "transport_error", serverId: spec.id,
          message: "Local stdio MCP is disabled by this Host's isolation policy." });
      }
      const { resolved, secretValues } = await this.resolveRecordSecrets(
        spec.transport.env,
        spec.id,
        spec.origin,
      );
      return new StdioTransport({
        serverId: spec.id,
        config: spec.transport,
        resolvedEnv: resolved,
        secretValues,
        logger: this.options.logger,
      });
    }
    const { resolved } = await this.resolveRecordSecrets(
      spec.transport.headers,
      spec.id,
      spec.origin,
    );
    return new StreamableHttpTransport({
      serverId: spec.id,
      config: spec.transport,
      resolvedHeaders: resolved,
      oauth: this.options.oauthFor?.(spec),
      fetchImpl: this.options.fetchImpl,
    });
  }

  private async resolveRecordSecrets(
    record: Record<string, string> | undefined,
    serverId: string,
    origin: McpServerOrigin,
  ): Promise<{ resolved: Record<string, string> | undefined; secretValues: string[] }> {
    if (!record) return { resolved: undefined, secretValues: [] };
    const resolved: Record<string, string> = {};
    const secretValues: string[] = [];

    for (const [k, v] of Object.entries(record)) {
      if (v.startsWith(SECRET_PREFIX)) {
        const secretName = v.slice(SECRET_PREFIX.length);
        if (!this.options.secretResolver) {
          throw new McpError({
            code: "auth_required",
            serverId,
            message: `Secret '${secretName}' referenced by MCP server '${serverId}', but no secret resolver is configured`,
          });
        }
        const val = await this.options.secretResolver.resolve(secretName, { serverId, origin });
        if (val === null) {
          throw new McpError({
            code: "auth_required",
            serverId,
            message: `Secret '${secretName}' not found for MCP server '${serverId}'`,
          });
        }
        resolved[k] = val;
        secretValues.push(val);
      } else {
        resolved[k] = v;
      }
    }
    return { resolved, secretValues };
  }

  private setCatalog(entry: ManagedServerEntry, discovered: McpDiscoveredCatalog): McpDiscoveredCatalog {
    const policy = entry.spec.restrictToTools;
    const catalog = policy || entry.spec.connectorToolMode ? { ...discovered,
      capabilities: discovered.capabilities.tools ? { tools: discovered.capabilities.tools } : {},
      tools: discovered.tools.filter(tool =>
        (!policy || policy.includes(tool.name)) &&
        (policy || entry.spec.connectorToolMode !== "read-only" ||
          (tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true))),
      prompts: [], resources: [], resourceTemplates: [] } : discovered;
    const bindings = new Map<string, { signature: string; binding: string }>();
    for (const tool of catalog.tools) {
      const signature = JSON.stringify(tool);
      const previous = entry.toolBindings.get(tool.name);
      bindings.set(tool.name, previous?.signature === signature
        ? previous : { signature, binding: randomBytes(32).toString("hex") });
    }
    entry.catalog = catalog;
    entry.toolBindings = bindings;
    return catalog;
  }

  private scheduleCatalogRefresh(entry: ManagedServerEntry): void {
    if (entry.disposed || this.closed) return;
    if (entry.refreshTimer) clearTimeout(entry.refreshTimer);
    entry.refreshTimer = setTimeout(() => {
      entry.refreshTimer = null;
      void this.refreshCatalogNow(entry);
    }, CATALOG_REFRESH_DEBOUNCE_MS);
    entry.refreshTimer.unref?.();
  }

  /** Re-discover tools on demand, including for servers without list_changed. */
  async refreshCatalog(serverId: string): Promise<void> {
    const entry = this.requireEnabledEntry(serverId);
    const session = await this.ensureConnectedSession(entry);
    const request = entry.catalogRequest = {};
    const discovered = await session.discoverCatalog();
    if (entry.catalogRequest !== request || this.servers.get(serverId) !== entry || entry.session !== session ||
        entry.disposed || this.closed) return;
    const catalog = this.setCatalog(entry, discovered);
    entry.updatedAtMs = Date.now();
    if (this.options.descriptorCache) await this.options.descriptorCache.set(entry.spec.id, catalog);
    this.emit({ type: "catalog_changed", serverId, catalog });
  }

  private async refreshCatalogNow(entry: ManagedServerEntry): Promise<void> {
    if (entry.disposed || this.closed || !entry.session?.isReady) return;
    try {
      await this.refreshCatalog(entry.spec.id);
    } catch (err) {
      this.options.logger?.warn?.("Failed to refresh MCP catalog after list_changed", {
        serverId: entry.spec.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private scheduleIdleParkIfEligible(entry: ManagedServerEntry): void {
    if (entry.disposed || this.closed) return;
    if (entry.spec.startupPolicy !== "on-demand") return;
    const idleMs = entry.spec.idleTimeoutMs;
    if (!idleMs || idleMs <= 0) return;
    if (entry.inflightCalls > 0) return;

    this.clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.disposed || this.closed || entry.inflightCalls > 0) return;
      void this.parkEntryIdle(entry);
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  private async parkEntryIdle(entry: ManagedServerEntry): Promise<void> {
    const session = entry.session;
    entry.session = null;
    this.setState(entry, "idle");
    if (session) {
      await session.close().catch(() => {});
    }
  }

  private scheduleReconnect(entry: ManagedServerEntry): void {
    if (entry.disposed || this.closed || !entry.spec.enabled) return;
    if (entry.spec.startupPolicy === "on-demand" && entry.catalog) {
      this.setState(entry, "idle");
      return;
    }

    const maxAttempts = this.options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
    if (entry.reconnectAttempts >= maxAttempts) {
      this.setState(entry, "failed");
      return;
    }

    entry.reconnectAttempts += 1;
    this.setState(entry, "reconnecting");
    const base = this.options.baseReconnectDelayMs ?? DEFAULT_BASE_RECONNECT_DELAY_MS;
    const delay = Math.min(30_000, base * 2 ** (entry.reconnectAttempts - 1));
    this.clearReconnectTimer(entry);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (entry.disposed || this.closed) return;
      void this.ensureConnectedSession(entry).catch(() => {
        this.scheduleReconnect(entry);
      });
    }, delay);
    entry.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(entry: ManagedServerEntry): void {
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
  }

  private clearIdleTimer(entry: ManagedServerEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private async teardownSession(entry: ManagedServerEntry): Promise<void> {
    this.clearReconnectTimer(entry);
    this.clearIdleTimer(entry);
    if (entry.refreshTimer) {
      clearTimeout(entry.refreshTimer);
      entry.refreshTimer = null;
    }
    const session = entry.session;
    entry.session = null;
    if (session) {
      await session.close().catch(() => {});
    }
  }

  private async disposeEntry(entry: ManagedServerEntry, emitRemoved: boolean): Promise<void> {
    entry.disposed = true;
    await this.teardownSession(entry);
    if (emitRemoved) {
      this.emit({ type: "server_removed", serverId: entry.spec.id });
    }
  }

  private requireEnabledEntry(serverId: string): ManagedServerEntry {
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new McpError({
        code: "server_not_found",
        serverId,
        message: `Unknown MCP server '${serverId}'`,
      });
    }
    if (!entry.spec.enabled) {
      throw new McpError({
        code: "server_not_ready",
        serverId,
        message: `MCP server '${serverId}' is disabled`,
      });
    }
    return entry;
  }

  private setState(entry: ManagedServerEntry, state: McpServerState): void {
    entry.state = state;
    entry.updatedAtMs = Date.now();
    this.emit({
      type: "server_state_changed",
      serverId: entry.spec.id,
      state,
      snapshot: this.toSnapshot(entry),
    });
  }

  private toSnapshot(entry: ManagedServerEntry): McpServerSnapshot {
    return {
      id: entry.spec.id,
      displayName: entry.spec.displayName ?? entry.spec.id,
      origin: entry.spec.origin,
      enabled: entry.spec.enabled,
      startupPolicy: entry.spec.startupPolicy ?? "eager",
      transportType: entry.spec.transport.type,
      endpointSummary: summarizeEndpoint(entry.spec.transport),
      state: entry.state,
      trustFingerprint: entry.trustFingerprint,
      protocolVersion: entry.catalog?.protocolVersion ?? entry.session?.protocolVersion ?? null,
      modern: entry.catalog?.modern ?? entry.session?.isModern ?? false,
      serverInfo: entry.catalog?.serverInfo ?? entry.session?.serverInfo ?? null,
      toolCount: entry.catalog?.tools.length ?? 0,
      resourceCount: entry.catalog?.resources.length ?? 0,
      promptCount: entry.catalog?.prompts.length ?? 0,
      lastError: entry.lastError,
      stderrTail: entry.session?.getStderrTail() ?? null,
      updatedAtMs: entry.updatedAtMs,
    };
  }

  private pushUniqueIssue(issue: McpIssue): void {
    const exists = this.issues.some(
      (i) => i.serverId === issue.serverId && i.code === issue.code,
    );
    if (!exists) {
      this.issues.push(issue);
    }
  }

  private removeIssuesFor(serverId: string, code: McpIssue["code"]): void {
    for (let i = this.issues.length - 1; i >= 0; i--) {
      const item = this.issues[i]!;
      if (item.serverId === serverId && item.code === code) {
        this.issues.splice(i, 1);
      }
    }
  }
}
