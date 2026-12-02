import type { InvokeResult } from "@duya/harness-sdk";
import type { JsonValue, ResourceDescriptor } from "@duya/protocol";
import {
  isCancelledError,
  type HarnessExtension,
  type ResourceDiscoveryClient,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../extensions/types.js";
import type { CommonControlState } from "../protocol.js";

export const MCP_RESOURCE_PREFIX = "/ext/mcp/" as const;
const SERVER_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEFAULT_MAX_TOOL_NAME_LEN = 64;

export type ParsedMcpResource =
  | { kind: "tool"; serverId: string; toolName: string; encodedToolName: string }
  | { kind: "resources"; serverId: string }
  | { kind: "prompts"; serverId: string };

export interface McpDiscoveredServerSummary {
  readonly serverId: string;
  readonly toolCount: number;
  readonly hasResources: boolean;
  readonly hasPrompts: boolean;
}

export interface DiscoverMcpOptions {
  /** Kernel resource prefix to query. Defaults to `/ext/mcp/`. */
  prefix?: string;
  /** Optional allowlist of MCP server IDs to expose. */
  allowServers?: ReadonlyArray<string>;
  /** Optional denylist of MCP server IDs to exclude. */
  excludeServers?: ReadonlyArray<string>;
  /** Max LLM tool name length (default 64 for Anthropic/OpenAI compatibility). */
  maxToolNameLength?: number;
  /** Prefix for generated LLM tool names (default `"mcp"` -> `mcp__<server>__<tool>`). */
  toolNamePrefix?: string;
  /** Expose `mcp_list_resources` / `mcp_read_resource` / `mcp_list_prompts` / `mcp_get_prompt` when available. Default true. */
  includeResourceAndPromptTools?: boolean;
}

export interface McpExtensionOptions extends DiscoverMcpOptions {
  /** Inject a compact `<mcp_servers>` pinnedPrefix summary when resources/prompts or deferred tools exist. Default true. */
  injectContextSummary?: boolean;
  /** Deterministic extension sort weight (default 50). */
  order?: number;
  /** MCP server IDs whose tools are always eagerly expanded (e.g. `["duya_app"]`). */
  eagerServers?: ReadonlyArray<string>;
  /** Defer non-eager MCP tools behind `tool_search` when their count exceeds this threshold (default 10). */
  deferThreshold?: number;
  /** Optional callback invoked when `tool_search` activates deferred tools for append-only registry updates. */
  onActivateTools?: (tools: ReadonlyArray<ToolDefinition>) => void;
}

export interface McpHarnessExtension<
  TControl extends CommonControlState = CommonControlState,
> extends HarnessExtension<TControl> {
  readonly servers: ReadonlyArray<McpDiscoveredServerSummary>;
  readonly hasToolSearch: boolean;
  readonly deferredCount: number;
  /**
   * Registers or replaces the append-only activation callback used by `tool_search`.
   */
  setOnActivateTools(cb: (tools: ReadonlyArray<ToolDefinition>) => void): void;
  /**
   * Re-queries `resources.list("/ext/mcp/")` and updates the extension's tool list.
   * Intended to be called at turn boundaries to preserve mid-turn KV-cache prefix stability.
   */
  refresh(): Promise<void>;
}

function shortHashHex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function decodeToolSegment(segment: string): string | null {
  if (!segment || segment.includes("/") || segment === "." || segment === "..") {
    return null;
  }
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === "%") {
      const hex = segment.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(segment.charCodeAt(i));
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/**
 * Parses a Kernel resource URI under `/ext/mcp/<serverId>/...`.
 */
export function parseMcpKernelResource(resource: string): ParsedMcpResource | null {
  if (!resource.startsWith(MCP_RESOURCE_PREFIX)) return null;
  const rest = resource.slice(MCP_RESOURCE_PREFIX.length);
  const parts = rest.split("/");
  const serverId = parts[0];
  if (!serverId || !SERVER_ID_REGEX.test(serverId)) return null;

  if (parts.length === 2 && parts[1] === "resources") {
    return { kind: "resources", serverId };
  }
  if (parts.length === 2 && parts[1] === "prompts") {
    return { kind: "prompts", serverId };
  }
  if (parts.length === 3 && parts[1] === "tools" && parts[2]) {
    const toolName = decodeToolSegment(parts[2]);
    if (!toolName) return null;
    return { kind: "tool", serverId, toolName, encodedToolName: parts[2] };
  }
  return null;
}

function sanitizeInputSchema(schema: JsonValue): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const obj = schema as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  if (out.type !== "object") out.type = "object";
  if (!out.properties || typeof out.properties !== "object" || Array.isArray(out.properties)) {
    out.properties = {};
  }
  return out;
}

function assignCollisionFreeNames(
  items: ReadonlyArray<{ serverId: string; toolName: string }>,
  prefix: string,
  maxLength: number,
): Map<string, string> {
  const candidates = items.map((item) => {
    const key = `${item.serverId}\0${item.toolName}`;
    const sanitized =
      item.toolName.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
    const base = `${prefix}__${item.serverId}__${sanitized}`;
    return { key, base };
  });

  const counts = new Map<string, number>();
  for (const c of candidates) {
    counts.set(c.base, (counts.get(c.base) ?? 0) + 1);
  }

  const assigned = new Map<string, string>();
  const used = new Set<string>();

  for (const c of candidates) {
    const needsHash = c.base.length > maxLength || (counts.get(c.base) ?? 0) > 1;
    let finalName: string;
    if (!needsHash) {
      finalName = c.base;
    } else {
      const suffix = `_${shortHashHex(c.key)}`;
      const head = c.base.slice(0, maxLength - suffix.length).replace(/_+$/, "");
      finalName = `${head}${suffix}`;
    }

    let counter = 1;
    while (used.has(finalName)) {
      const suffix = `_${shortHashHex(`${c.key}#${counter++}`)}`;
      const head = c.base.slice(0, maxLength - suffix.length).replace(/_+$/, "");
      finalName = `${head}${suffix}`;
    }
    used.add(finalName);
    assigned.set(c.key, finalName);
  }

  return assigned;
}

function formatMcpContentSummary(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? content : JSON.stringify(content ?? "");
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else if (b.type === "resource" && b.resource && typeof b.resource === "object") {
      const r = b.resource as Record<string, unknown>;
      if (typeof r.text === "string") {
        parts.push(r.text);
      } else {
        parts.push(`[MCP resource: ${String(r.uri ?? "unknown")}]`);
      }
    } else if (b.type === "image" || b.type === "audio") {
      parts.push(`[MCP ${String(b.type)} content: ${String(b.mimeType ?? "unknown")}]`);
    } else if (b.type === "resource_link") {
      parts.push(`[MCP resource_link: ${String(b.uri ?? "")}]`);
    }
  }
  return parts.join("\n");
}

/**
 * Normalizes a Kernel reply from `/ext/mcp/<serverId>/tools/<tool>` into a standard
 * Harness tool result (`ok`, `output`, `error`), honoring MCP `isError: true`.
 */
export function normalizeMcpInvokeReply(reply: InvokeResult): {
  ok: boolean;
  output: unknown;
  error?: string;
} {
  const raw = reply.output;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const isErr = obj.isError === true;
    const text = formatMcpContentSummary(obj.content);
    const structured =
      obj.structuredContent && typeof obj.structuredContent === "object"
        ? obj.structuredContent
        : undefined;

    const output = structured
      ? { text, structuredContent: structured, ...(obj.truncated ? { truncated: true } : {}) }
      : text || raw;

    if (isErr) {
      return {
        ok: false,
        output,
        error: text || "MCP tool returned isError: true",
      };
    }
    return { ok: true, output };
  }
  return { ok: true, output: raw };
}

function buildMcpToolDefinition(
  llmName: string,
  desc: ResourceDescriptor,
): ToolDefinition {
  return {
    definition: {
      name: llmName,
      description: desc.description ?? `Invoke MCP tool ${desc.resource}`,
      inputSchema: sanitizeInputSchema(desc.args_schema),
    },
    streamOnTrapResume: true,
    async execute(
      input: Record<string, unknown>,
      ctx: ToolInvokeContext,
    ): Promise<ToolExecOutcome> {
      try {
        const res = await ctx.kernel.invoke(
          desc.resource,
          desc.action,
          input as JsonValue,
          {
            idempotencyKey: ctx.idempotencyKey,
            onTrap: "return_pending",
            onStart: ctx.onStart,
          },
        );
        if (res.effect_status === "trap_pending") {
          return {
            kind: "trap_pending",
            callId: res.call_id,
            trapId: res.trap_id ?? "",
            idempotencyKey: ctx.idempotencyKey,
            resource: desc.resource,
            action: desc.action,
            args: input,
          };
        }
        const normalized = normalizeMcpInvokeReply(res);
        return {
          kind: "done",
          callId: res.call_id,
          ok: normalized.ok,
          output: normalized.output,
          ...(normalized.error ? { error: normalized.error } : {}),
        };
      } catch (err) {
        if (isCancelledError(err)) throw err;
        const callId =
          err &&
          typeof err === "object" &&
          typeof (err as { callId?: unknown }).callId === "string"
            ? (err as { callId: string }).callId
            : undefined;
        return {
          kind: "done",
          ...(callId ? { callId } : {}),
          ok: false,
          output: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    normalizeTrapResult(reply: InvokeResult) {
      return normalizeMcpInvokeReply(reply);
    },
  };
}

function buildMetaTools(
  resourceServers: ReadonlySet<string>,
  promptServers: ReadonlySet<string>,
): ToolDefinition[] {
  const tools: ToolDefinition[] = [];

  if (resourceServers.size > 0) {
    const serverEnum = [...resourceServers].sort();
    tools.push(
      {
        definition: {
          name: "mcp_list_resources",
          description: "List MCP resources exposed by a connected MCP server.",
          inputSchema: {
            type: "object",
            properties: {
              server: { type: "string", enum: serverEnum },
            },
            required: ["server"],
          },
        },
        async execute(input, ctx): Promise<ToolExecOutcome> {
          const server = typeof input.server === "string" ? input.server : "";
          if (!resourceServers.has(server)) {
            return { kind: "done", ok: false, output: null, error: `Unknown MCP resource server '${server}'` };
          }
          try {
            const res = await ctx.kernel.invoke(
              `${MCP_RESOURCE_PREFIX}${server}/resources`,
              "list",
              {},
              { idempotencyKey: null, onStart: ctx.onStart },
            );
            return { kind: "done", callId: res.call_id, ok: true, output: res.output };
          } catch (err) {
            if (isCancelledError(err)) throw err;
            return { kind: "done", ok: false, output: null, error: err instanceof Error ? err.message : String(err) };
          }
        },
      },
      {
        definition: {
          name: "mcp_read_resource",
          description: "Read a specific MCP resource URI from a connected MCP server.",
          inputSchema: {
            type: "object",
            properties: {
              server: { type: "string", enum: serverEnum },
              uri: { type: "string" },
            },
            required: ["server", "uri"],
          },
        },
        async execute(input, ctx): Promise<ToolExecOutcome> {
          const server = typeof input.server === "string" ? input.server : "";
          const uri = typeof input.uri === "string" ? input.uri : "";
          if (!resourceServers.has(server)) {
            return { kind: "done", ok: false, output: null, error: `Unknown MCP resource server '${server}'` };
          }
          try {
            const res = await ctx.kernel.invoke(
              `${MCP_RESOURCE_PREFIX}${server}/resources`,
              "read",
              { uri },
              { idempotencyKey: null, onStart: ctx.onStart },
            );
            return { kind: "done", callId: res.call_id, ok: true, output: res.output };
          } catch (err) {
            if (isCancelledError(err)) throw err;
            return { kind: "done", ok: false, output: null, error: err instanceof Error ? err.message : String(err) };
          }
        },
      },
    );
  }

  if (promptServers.size > 0) {
    const serverEnum = [...promptServers].sort();
    tools.push(
      {
        definition: {
          name: "mcp_list_prompts",
          description: "List MCP prompts exposed by a connected MCP server.",
          inputSchema: {
            type: "object",
            properties: {
              server: { type: "string", enum: serverEnum },
            },
            required: ["server"],
          },
        },
        async execute(input, ctx): Promise<ToolExecOutcome> {
          const server = typeof input.server === "string" ? input.server : "";
          if (!promptServers.has(server)) {
            return { kind: "done", ok: false, output: null, error: `Unknown MCP prompt server '${server}'` };
          }
          try {
            const res = await ctx.kernel.invoke(
              `${MCP_RESOURCE_PREFIX}${server}/prompts`,
              "list",
              {},
              { idempotencyKey: null, onStart: ctx.onStart },
            );
            return { kind: "done", callId: res.call_id, ok: true, output: res.output };
          } catch (err) {
            if (isCancelledError(err)) throw err;
            return { kind: "done", ok: false, output: null, error: err instanceof Error ? err.message : String(err) };
          }
        },
      },
      {
        definition: {
          name: "mcp_get_prompt",
          description: "Render a named MCP prompt from a connected MCP server.",
          inputSchema: {
            type: "object",
            properties: {
              server: { type: "string", enum: serverEnum },
              name: { type: "string" },
              arguments: { type: "object", additionalProperties: { type: "string" } },
            },
            required: ["server", "name"],
          },
        },
        async execute(input, ctx): Promise<ToolExecOutcome> {
          const server = typeof input.server === "string" ? input.server : "";
          const name = typeof input.name === "string" ? input.name : "";
          if (!promptServers.has(server)) {
            return { kind: "done", ok: false, output: null, error: `Unknown MCP prompt server '${server}'` };
          }
          try {
            const res = await ctx.kernel.invoke(
              `${MCP_RESOURCE_PREFIX}${server}/prompts`,
              "get",
              {
                name,
                ...(input.arguments && typeof input.arguments === "object"
                  ? { arguments: input.arguments as JsonValue }
                  : {}),
              },
              { idempotencyKey: null, onStart: ctx.onStart },
            );
            return { kind: "done", callId: res.call_id, ok: true, output: res.output };
          } catch (err) {
            if (isCancelledError(err)) throw err;
            return { kind: "done", ok: false, output: null, error: err instanceof Error ? err.message : String(err) };
          }
        },
      },
    );
  }

  return tools;
}

interface DiscoveredMcpToolEntry {
  readonly serverId: string;
  readonly toolName: string;
  readonly tool: ToolDefinition;
}

interface InternalMcpDiscovery {
  readonly toolEntries: DiscoveredMcpToolEntry[];
  readonly metaTools: ToolDefinition[];
  readonly tools: ToolDefinition[];
  readonly servers: McpDiscoveredServerSummary[];
}

async function discoverMcpInternal(
  resources: ResourceDiscoveryClient,
  options: DiscoverMcpOptions = {},
): Promise<InternalMcpDiscovery> {
  const prefix = options.prefix ?? MCP_RESOURCE_PREFIX;
  const allowSet = options.allowServers ? new Set(options.allowServers) : null;
  const excludeSet = new Set(options.excludeServers ?? []);
  const maxLen = Math.max(16, options.maxToolNameLength ?? DEFAULT_MAX_TOOL_NAME_LEN);
  const namePrefix = options.toolNamePrefix ?? "mcp";

  let descriptors: ResourceDescriptor[];
  try {
    descriptors = await resources.list(prefix);
  } catch {
    return { toolEntries: [], metaTools: [], tools: [], servers: [] };
  }

  const rawEntries: Array<{ serverId: string; toolName: string; desc: ResourceDescriptor }> = [];
  const resourceServers = new Set<string>();
  const promptServers = new Set<string>();
  const serverToolCounts = new Map<string, number>();

  for (const desc of descriptors) {
    const parsed = parseMcpKernelResource(desc.resource);
    if (!parsed) continue;
    if (allowSet && !allowSet.has(parsed.serverId)) continue;
    if (excludeSet.has(parsed.serverId)) continue;

    if (parsed.kind === "tool" && desc.action === "call") {
      rawEntries.push({ serverId: parsed.serverId, toolName: parsed.toolName, desc });
      serverToolCounts.set(parsed.serverId, (serverToolCounts.get(parsed.serverId) ?? 0) + 1);
    } else if (parsed.kind === "resources" && desc.action === "read") {
      resourceServers.add(parsed.serverId);
    } else if (parsed.kind === "prompts" && desc.action === "get") {
      promptServers.add(parsed.serverId);
    }
  }

  const nameMap = assignCollisionFreeNames(rawEntries, namePrefix, maxLen);
  const toolEntries: DiscoveredMcpToolEntry[] = rawEntries.map((entry) => {
    const llmName = nameMap.get(`${entry.serverId}\0${entry.toolName}`)!;
    return {
      serverId: entry.serverId,
      toolName: entry.toolName,
      tool: buildMcpToolDefinition(llmName, entry.desc),
    };
  });

  const metaTools =
    options.includeResourceAndPromptTools !== false
      ? buildMetaTools(resourceServers, promptServers)
      : [];
  const tools: ToolDefinition[] = [
    ...toolEntries.map((e) => e.tool),
    ...metaTools,
  ];

  const allServerIds = new Set<string>([
    ...serverToolCounts.keys(),
    ...resourceServers,
    ...promptServers,
  ]);
  const servers: McpDiscoveredServerSummary[] = [...allServerIds]
    .sort()
    .map((serverId) => ({
      serverId,
      toolCount: serverToolCounts.get(serverId) ?? 0,
      hasResources: resourceServers.has(serverId),
      hasPrompts: promptServers.has(serverId),
    }));

  return { toolEntries, metaTools, tools, servers };
}

/**
 * Discovers Kernel-granted MCP tools, resources, and prompts under `/ext/mcp/`
 * and adapts them into sandbox-safe `ToolDefinition`s.
 */
export async function discoverMcpCapabilities(
  resources: ResourceDiscoveryClient,
  options: DiscoverMcpOptions = {},
): Promise<{
  tools: ToolDefinition[];
  servers: McpDiscoveredServerSummary[];
}> {
  const { tools, servers } = await discoverMcpInternal(resources, options);
  return { tools, servers };
}

/**
 * Convenience helper returning only the discovered MCP `ToolDefinition[]`.
 */
export async function discoverMcpTools(
  resources: ResourceDiscoveryClient,
  options: DiscoverMcpOptions = {},
): Promise<ToolDefinition[]> {
  const { tools } = await discoverMcpCapabilities(resources, options);
  return tools;
}

function sortToolsByName(tools: ReadonlyArray<ToolDefinition>): ToolDefinition[] {
  return [...tools].sort((a, b) => a.definition.name.localeCompare(b.definition.name));
}

function buildToolSearchTool(
  getDeferred: () => ReadonlyArray<DiscoveredMcpToolEntry>,
  activatedNames: Set<string>,
  getOnActivate: () => ((tools: ReadonlyArray<ToolDefinition>) => void) | undefined,
): ToolDefinition {
  return {
    definition: {
      name: "tool_search",
      description:
        "Search deferred MCP tools by keyword or server ID and activate matching tools for subsequent steps.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords or tool name fragments to search for.",
          },
          server: {
            type: "string",
            description: "Optional MCP server ID filter.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "Maximum number of tools to activate (default 5).",
          },
        },
        required: ["query"],
      },
    },
    readOnly: true,
    async execute(input: Record<string, unknown>): Promise<ToolExecOutcome> {
      const rawQuery = typeof input.query === "string" ? input.query.trim() : "";
      const serverFilter = typeof input.server === "string" ? input.server.trim() : "";
      const rawLimit = typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 5;
      const limit = Math.max(1, Math.min(20, Math.floor(rawLimit)));

      if (!rawQuery && !serverFilter) {
        return {
          kind: "done",
          ok: false,
          output: null,
          error: "tool_search requires a non-empty query or server filter",
        };
      }

      const tokens = rawQuery
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length > 0);

      const pool = getDeferred().filter((entry) =>
        serverFilter ? entry.serverId === serverFilter : true,
      );

      const scored: Array<{ entry: DiscoveredMcpToolEntry; score: number }> = [];
      for (const entry of pool) {
        if (tokens.length === 0) {
          scored.push({ entry, score: 1 });
          continue;
        }
        const haystack = [
          entry.serverId,
          entry.tool.definition.name,
          entry.toolName,
          entry.tool.definition.description ?? "",
        ]
          .join(" ")
          .toLowerCase();

        let hits = 0;
        for (const tok of tokens) {
          if (haystack.includes(tok)) hits++;
        }
        if (hits > 0) {
          // Prefer entries matching all query tokens over partial matches.
          const bonus = hits === tokens.length ? 100 : 0;
          scored.push({ entry, score: bonus + hits });
        }
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.entry.tool.definition.name.localeCompare(b.entry.tool.definition.name);
      });

      const matches = scored.slice(0, limit).map((s) => s.entry);
      const newlyActivated: ToolDefinition[] = [];
      for (const match of matches) {
        const name = match.tool.definition.name;
        if (!activatedNames.has(name)) {
          activatedNames.add(name);
          newlyActivated.push(match.tool);
        }
      }

      if (newlyActivated.length > 0) {
        getOnActivate()?.(newlyActivated);
      }

      return {
        kind: "done",
        ok: true,
        output: {
          matched: matches.map((m) => ({
            name: m.tool.definition.name,
            server: m.serverId,
            description: m.tool.definition.description ?? "",
          })),
          activated: newlyActivated.map((t) => t.definition.name),
        },
      };
    },
  };
}

/**
 * Creates a first-class `HarnessExtension` for MCP capabilities discovered via Kernel
 * `ctx.resources.list("/ext/mcp/")`.
 *
 * - Strictly sandbox-safe: performs zero direct I/O, spawns zero processes, holds zero secrets.
 * - Partitions tools into eager servers vs. deferred pool behind `tool_search` when over threshold.
 * - Exposes `.refresh()` so agent strategies can refresh tools cleanly at turn boundaries.
 */
export async function createMcpExtension<
  TControl extends CommonControlState = CommonControlState,
>(
  resources: ResourceDiscoveryClient,
  options: McpExtensionOptions = {},
): Promise<McpHarnessExtension<TControl>> {
  const injectSummary = options.injectContextSummary ?? true;
  const order = options.order ?? 50;
  const eagerServerSet = new Set(options.eagerServers ?? []);
  const deferThreshold = options.deferThreshold ?? 10;
  let onActivateTools = options.onActivateTools;

  let current = await discoverMcpInternal(resources, options);
  const activatedNames = new Set<string>();
  let exposedTools: ToolDefinition[] = [];
  let deferredEntries: DiscoveredMcpToolEntry[] = [];
  let toolSearchActive = false;

  const toolSearchTool = buildToolSearchTool(
    () => deferredEntries,
    activatedNames,
    () => onActivateTools,
  );

  function rebuildPartition(discovery: InternalMcpDiscovery): void {
    const eager: ToolDefinition[] = [...discovery.metaTools];
    const nonEager: DiscoveredMcpToolEntry[] = [];

    for (const entry of discovery.toolEntries) {
      if (eagerServerSet.has(entry.serverId)) {
        eager.push(entry.tool);
      } else {
        nonEager.push(entry);
      }
    }

    const sortedEager = sortToolsByName(eager);
    const sortedNonEager = [...nonEager].sort((a, b) =>
      a.tool.definition.name.localeCompare(b.tool.definition.name),
    );

    if (sortedNonEager.length > deferThreshold) {
      toolSearchActive = true;
      deferredEntries = sortedNonEager;
      exposedTools = [...sortedEager, toolSearchTool];
    } else {
      toolSearchActive = false;
      deferredEntries = [];
      exposedTools = [...sortedEager, ...sortedNonEager.map((e) => e.tool)];
    }
  }

  rebuildPartition(current);

  const ext: McpHarnessExtension<TControl> = {
    name: "mcp",
    order,
    get tools(): ToolDefinition[] {
      return exposedTools;
    },
    get servers(): ReadonlyArray<McpDiscoveredServerSummary> {
      return current.servers;
    },
    get hasToolSearch(): boolean {
      return toolSearchActive;
    },
    get deferredCount(): number {
      return deferredEntries.length;
    },
    setOnActivateTools(cb: (tools: ReadonlyArray<ToolDefinition>) => void): void {
      onActivateTools = cb;
    },
    async refresh(): Promise<void> {
      current = await discoverMcpInternal(resources, options);
      activatedNames.clear();
      rebuildPartition(current);
    },
    async contextSlots() {
      if (!injectSummary) return {};
      const lines: string[] = [];
      for (const s of current.servers) {
        const isDeferredServer =
          toolSearchActive && s.toolCount > 0 && !eagerServerSet.has(s.serverId);
        if (!s.hasResources && !s.hasPrompts && !isDeferredServer) continue;

        const caps: string[] = [];
        if (s.toolCount > 0) {
          caps.push(
            isDeferredServer
              ? `${s.toolCount} deferred tools (use tool_search)`
              : `${s.toolCount} tools`,
          );
        }
        if (s.hasResources) caps.push("resources");
        if (s.hasPrompts) caps.push("prompts");
        lines.push(`- ${s.serverId}: ${caps.join(", ")}`);
      }
      if (lines.length === 0) return {};
      return {
        pinnedPrefix: [`<mcp_servers>\n${lines.join("\n")}\n</mcp_servers>`],
      };
    },
  };

  return ext;
}
