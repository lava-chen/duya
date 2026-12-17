import type {
  McpImplementationInfo,
  McpPrompt,
  McpResource,
  McpResourceTemplate,
  McpServerCapabilities,
  McpTool,
} from "./protocol.js";

export type McpServerOrigin =
  | { kind: "user"; sourcePath?: string }
  | { kind: "workspace"; workspacePath: string; sourcePath?: string }
  | { kind: "plugin"; pluginId: string; pluginVersion?: string }
  | { kind: "builtin" }
  | { kind: "runtime"; ownerId: string };

export type McpStartupPolicy = "eager" | "on-demand";

export interface McpStdioTransportConfig {
  type: "stdio";
  /** Explicitly authorize one workspace for a Host-supported isolated MCP adapter. */
  workspaceIsolation?: { root: string };
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface McpStreamableHttpTransportConfig {
  type: "streamable-http";
  url: string;
  headers?: Record<string, string>;
  /** Must be explicitly true to allow non-HTTPS http://localhost or http://127.0.0.1 URLs. */
  allowInsecureLocalhost?: boolean;
}

export type McpTransportConfig =
  | McpStdioTransportConfig
  | McpStreamableHttpTransportConfig;

export interface McpServerConfig {
  /** Canonical server ID matching `^[a-z0-9][a-z0-9_-]{0,63}$`. */
  id: string;
  displayName?: string;
  origin: McpServerOrigin;
  enabled: boolean;
  startupPolicy?: McpStartupPolicy;
  transport: McpTransportConfig;
  /**
   * Default false: all MCP tools are treated as `side_effect: true` so Kernel Trap & Effect Ledger
   * protect mutations. Set true only for trusted servers whose `readOnlyHint` annotations are honored.
   */
  trustReadOnlyHints?: boolean;
  /** Host-only capability policy: expose exactly these tool names, no prompts or resources. */
  restrictToTools?: readonly string[];
  /** Host-only: publish only discovered tools and bind exact grants to each live definition. */
  connectorToolMode?: "read-only" | "read-write";
  /** A host-approved, zero-argument read required before advertising this connector. */
  readinessProbeTool?: string;
  /**
   * Default false: timed-out/disconnected side-effect tools are never marked retryable unless
   * both the server sets `idempotentHint: true` and this flag is explicitly enabled.
   */
  trustIdempotentHints?: boolean;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  toolTimeoutsMs?: Record<string, number>;
  /** Optional idle park timeout (ms) when `startupPolicy === "on-demand"`. */
  idleTimeoutMs?: number;
  /** Max serialized output bytes per tool call / resource read (default 256 KiB). */
  maxOutputBytes?: number;
  allowedAgentProtocols?: string[];
}

export type McpServerState =
  | "untrusted"
  | "stopped"
  | "connecting"
  | "initializing"
  | "ready"
  | "idle"
  | "reconnecting"
  | "failed";

export interface McpDiscoveredCatalog {
  protocolVersion: string;
  /** True when `protocolVersion` is a modern (stateless, per-request `_meta`) revision. */
  modern: boolean;
  serverInfo: McpImplementationInfo;
  capabilities: McpServerCapabilities;
  tools: McpTool[];
  resources: McpResource[];
  resourceTemplates: McpResourceTemplate[];
  prompts: McpPrompt[];
  fetchedAtMs: number;
  /** 2026-07-28 cache hint from the server; `undefined` for legacy servers. */
  ttlMs?: number;
  cacheScope?: "public" | "private";
  /** Versions the server advertised via `server/discover`; empty for legacy servers. */
  supportedVersions?: string[];
}

/**
 * Browser- and UI-safe server status snapshot. Never contains raw secrets, auth headers, or env values.
 */
export interface McpServerSnapshot {
  readonly id: string;
  readonly displayName: string;
  readonly origin: McpServerOrigin;
  readonly enabled: boolean;
  readonly startupPolicy: McpStartupPolicy;
  readonly transportType: "stdio" | "streamable-http" | "in-memory";
  /** Redacted summary (e.g. command + arg count, or sanitized URL origin/path) for trust prompts & UI. */
  readonly endpointSummary: string;
  readonly state: McpServerState;
  readonly trustFingerprint: string | null;
  readonly protocolVersion: string | null;
  /** True when the negotiated revision is modern (stateless). */
  readonly modern: boolean;
  readonly serverInfo: McpImplementationInfo | null;
  readonly toolCount: number;
  readonly resourceCount: number;
  readonly promptCount: number;
  readonly lastError: string | null;
  readonly stderrTail: string | null;
  readonly updatedAtMs: number;
}

/**
 * Precedence order when multiple sources declare the same canonical server ID.
 * Higher number wins.
 */
export function originPrecedence(origin: McpServerOrigin): number {
  switch (origin.kind) {
    case "runtime":
      return 50;
    case "user":
      return 40;
    case "workspace":
      return 30;
    case "plugin":
      return 20;
    case "builtin":
      return 10;
  }
}

/**
 * Computes a deterministic, human-readable trust fingerprint for workspace-origin servers.
 * Any change to workspace path, server ID, command, args, cwd, or URL invalidates prior approval.
 */
export function computeServerTrustFingerprint(
  id: string,
  origin: McpServerOrigin,
  transport: McpTransportConfig | { type: "in-memory" },
): string | null {
  if (origin.kind !== "workspace") return null;
  if (transport.type === "stdio") {
    return JSON.stringify({
      v: 1,
      workspacePath: origin.workspacePath,
      id,
      type: "stdio",
      command: transport.command,
      args: transport.args ?? [],
      cwd: transport.cwd ?? null,
      workspaceIsolation: transport.workspaceIsolation ?? null,
    });
  }
  if (transport.type === "streamable-http") {
    return JSON.stringify({
      v: 1,
      workspacePath: origin.workspacePath,
      id,
      type: "streamable-http",
      url: transport.url,
    });
  }
  return null;
}

export function isLoopbackOrPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::"
  ) {
    return true;
  }
  // IPv4 private / link-local ranges: 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  // IPv6 ULA / link-local: fc00::/7, fe80::/10
  if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) {
    return true;
  }
  return false;
}

/**
 * Returns true if the server spec must pass Workspace Trust approval before connecting/spawning.
 * Workspace stdio commands ALWAYS require trust; workspace HTTP servers also require trust
 * (especially to prevent probing loopback/private services on repo open).
 */
export function requiresWorkspaceTrust(
  origin: McpServerOrigin,
  transport: McpTransportConfig | { type: "in-memory" },
): boolean {
  if (origin.kind !== "workspace") return false;
  return transport.type === "stdio" || transport.type === "streamable-http";
}
