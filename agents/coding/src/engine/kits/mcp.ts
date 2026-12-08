import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  buildCollisionFreeToolNames,
  MCP_BINDING_ARG,
  MCP_BINDING_SCHEMA_KEY,
  MCP_KERNEL_ROOT_PREFIX,
  normalizeMcpInvokeReply,
  parseMcpResourceUri,
  sanitizeToolInputSchema,
} from "@duya/mcp/helpers";
import type { InvokeResult } from "@duya-ai/harness-sdk";
import type { ResourceDiscoveryClient } from "@duya-ai/harness-sdk";
import type { CapabilityGrant, JsonValue, ResourceDescriptor } from "@duya-ai/protocol";
import {
  isCancelledError,
  type HarnessExtension,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../extensions/types.js";
import type { CommonControlState } from "../../protocol.js";
import { resourceCapability, serverCapability } from "../tools/mcp.js";
import { codingToolVisible } from "../tools/registry.js";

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
  /** Deterministic extension sort weight (default 50). */
  order?: number;
}

export interface McpHarnessExtension<
  TControl extends CommonControlState = CommonControlState,
> extends HarnessExtension<TControl> {
  readonly servers: ReadonlyArray<McpDiscoveredServerSummary>;
  readonly hasToolSearch: true;
  readonly deferredCount: number;
  refresh(grants?: readonly CapabilityGrant[]): Promise<void>;
}

function buildMcpToolDefinition(
  llmName: string,
  desc: ResourceDescriptor,
  binding?: string,
): ToolDefinition {
  const inputSchema = sanitizeToolInputSchema(desc.args_schema);
  delete inputSchema[MCP_BINDING_SCHEMA_KEY];
  return {
    capability: resourceCapability(desc.resource, desc.action, desc.args_schema),
    definition: {
      name: llmName,
      description: desc.description ?? `Invoke MCP tool ${desc.resource}`,
      inputSchema,
    },
    streamOnTrapResume: true,
    async execute(
      input: Record<string, unknown>,
      ctx: ToolInvokeContext,
    ): Promise<ToolExecOutcome> {
      try {
        const args = binding ? { ...input, [MCP_BINDING_ARG]: binding } : input;
        const res = await ctx.kernel.invoke(
          desc.resource,
          desc.action,
          args as JsonValue,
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
            args,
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
  resourceListServers: ReadonlySet<string>,
  resourceReadServers: ReadonlySet<string>,
  promptListServers: ReadonlySet<string>,
  promptGetServers: ReadonlySet<string>,
  stableDefinitions = false,
): ToolDefinition[] {
  const tools: ToolDefinition[] = [];

  if (stableDefinitions || resourceListServers.size > 0) {
    const serverEnum = [...resourceListServers].sort();
    tools.push(
      {
        capability: serverCapability(resourceListServers, "resources", "list"),
        definition: {
          name: "mcp_list_resources",
          description: "List MCP resources exposed by a connected MCP server.",
          inputSchema: {
            type: "object",
            properties: {
              server: { type: "string", ...(stableDefinitions ? {} : { enum: serverEnum }) },
            },
            required: ["server"],
          },
        },
        async execute(input, ctx): Promise<ToolExecOutcome> {
          const server = typeof input.server === "string" ? input.server : "";
          if (!resourceListServers.has(server)) {
            return { kind: "done", ok: false, output: null, error: `Unknown MCP resource server '${server}'` };
          }
          try {
            const res = await ctx.kernel.invoke(
              `${MCP_KERNEL_ROOT_PREFIX}${server}/resources`,
              "list",
              {},
              { idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart },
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
  if (stableDefinitions || resourceReadServers.size > 0) {
    const serverEnum = [...resourceReadServers].sort();
    tools.push(
      {
        capability: serverCapability(resourceReadServers, "resources", "read"),
        definition: {
          name: "mcp_read_resource",
          description: "Read a specific MCP resource URI from a connected MCP server.",
          inputSchema: {
            type: "object",
            properties: {
              server: { type: "string", ...(stableDefinitions ? {} : { enum: serverEnum }) },
              uri: { type: "string" },
            },
            required: ["server", "uri"],
          },
        },
        async execute(input, ctx): Promise<ToolExecOutcome> {
          const server = typeof input.server === "string" ? input.server : "";
          const uri = typeof input.uri === "string" ? input.uri : "";
          if (!resourceReadServers.has(server)) {
            return { kind: "done", ok: false, output: null, error: `Unknown MCP resource server '${server}'` };
          }
          try {
            const res = await ctx.kernel.invoke(
              `${MCP_KERNEL_ROOT_PREFIX}${server}/resources`,
              "read",
              { uri },
              { idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart },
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

  if (stableDefinitions || promptListServers.size > 0) {
    const serverEnum = [...promptListServers].sort();
    tools.push(
      {
        capability: serverCapability(promptListServers, "prompts", "list"),
        definition: {
          name: "mcp_list_prompts",
          description: "List MCP prompts exposed by a connected MCP server.",
          inputSchema: {
            type: "object",
            properties: {
              server: { type: "string", ...(stableDefinitions ? {} : { enum: serverEnum }) },
            },
            required: ["server"],
          },
        },
        async execute(input, ctx): Promise<ToolExecOutcome> {
          const server = typeof input.server === "string" ? input.server : "";
          if (!promptListServers.has(server)) {
            return { kind: "done", ok: false, output: null, error: `Unknown MCP prompt server '${server}'` };
          }
          try {
            const res = await ctx.kernel.invoke(
              `${MCP_KERNEL_ROOT_PREFIX}${server}/prompts`,
              "list",
              {},
              { idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart },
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
  if (stableDefinitions || promptGetServers.size > 0) {
    const serverEnum = [...promptGetServers].sort();
    tools.push(
      {
        capability: serverCapability(promptGetServers, "prompts", "get"),
        definition: {
          name: "mcp_get_prompt",
          description: "Render a named MCP prompt from a connected MCP server.",
          inputSchema: {
            type: "object",
            properties: {
              server: { type: "string", ...(stableDefinitions ? {} : { enum: serverEnum }) },
              name: { type: "string" },
              arguments: { type: "object", additionalProperties: { type: "string" } },
            },
            required: ["server", "name"],
          },
        },
        async execute(input, ctx): Promise<ToolExecOutcome> {
          const server = typeof input.server === "string" ? input.server : "";
          const name = typeof input.name === "string" ? input.name : "";
          if (!promptGetServers.has(server)) {
            return { kind: "done", ok: false, output: null, error: `Unknown MCP prompt server '${server}'` };
          }
          try {
            const res = await ctx.kernel.invoke(
              `${MCP_KERNEL_ROOT_PREFIX}${server}/prompts`,
              "get",
              {
                name,
                ...(input.arguments && typeof input.arguments === "object"
                  ? { arguments: input.arguments as JsonValue }
                  : {}),
              },
              { idempotencyKey: ctx.idempotencyKey, onStart: ctx.onStart },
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
  readonly resource: string;
  readonly binding?: string;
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
  requireDiscovery = false,
  grants?: readonly CapabilityGrant[],
): Promise<InternalMcpDiscovery> {
  const prefix = options.prefix ?? MCP_KERNEL_ROOT_PREFIX;
  const allowSet = options.allowServers ? new Set(options.allowServers) : null;
  const excludeSet = new Set(options.excludeServers ?? []);

  let descriptors: ResourceDescriptor[];
  try {
    descriptors = await resources.list(prefix);
  } catch (error) {
    if (isCancelledError(error) || requireDiscovery) throw error;
    return { toolEntries: [], metaTools: [], tools: [], servers: [] };
  }

  const rawEntries: Array<{ serverId: string; toolName: string; desc: ResourceDescriptor }> = [];
  const resourceListServers = new Set<string>();
  const resourceReadServers = new Set<string>();
  const promptListServers = new Set<string>();
  const promptGetServers = new Set<string>();
  const serverToolCounts = new Map<string, number>();

  for (const desc of descriptors) {
    if (grants && !codingToolVisible(resourceCapability(desc.resource, desc.action, desc.args_schema), grants, [], null, "/workspace")) continue;
    const parsed = parseMcpResourceUri(desc.resource);
    if (!parsed) continue;
    if (allowSet && !allowSet.has(parsed.serverId)) continue;
    if (excludeSet.has(parsed.serverId)) continue;

    if (parsed.kind === "tool" && desc.action === "call") {
      rawEntries.push({ serverId: parsed.serverId, toolName: parsed.toolName, desc });
      serverToolCounts.set(parsed.serverId, (serverToolCounts.get(parsed.serverId) ?? 0) + 1);
    } else if (parsed.kind === "resources" && desc.action === "list") {
      resourceListServers.add(parsed.serverId);
    } else if (parsed.kind === "resources" && desc.action === "read") {
      resourceReadServers.add(parsed.serverId);
    } else if (parsed.kind === "prompts" && desc.action === "list") {
      promptListServers.add(parsed.serverId);
    } else if (parsed.kind === "prompts" && desc.action === "get") {
      promptGetServers.add(parsed.serverId);
    }
  }

  const nameMap = buildCollisionFreeToolNames(rawEntries, {
    prefix: options.toolNamePrefix,
    maxLength: options.maxToolNameLength,
  });
  const toolEntries: DiscoveredMcpToolEntry[] = rawEntries.map((entry) => {
    const llmName = nameMap.get(`${entry.serverId}\0${entry.toolName}`)!;
    const schema = sanitizeToolInputSchema(entry.desc.args_schema);
    const value = schema[MCP_BINDING_SCHEMA_KEY];
    const binding = typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
    return {
      serverId: entry.serverId,
      toolName: entry.toolName,
      resource: entry.desc.resource,
      binding,
      tool: buildMcpToolDefinition(llmName, entry.desc, binding),
    };
  });

  const metaTools =
    options.includeResourceAndPromptTools !== false
      ? buildMetaTools(resourceListServers, resourceReadServers, promptListServers, promptGetServers)
      : [];
  const tools: ToolDefinition[] = [
    ...toolEntries.map((e) => e.tool),
    ...metaTools,
  ];

  const allServerIds = new Set<string>([
    ...serverToolCounts.keys(),
    ...resourceListServers,
    ...resourceReadServers,
    ...promptListServers,
    ...promptGetServers,
  ]);
  const servers: McpDiscoveredServerSummary[] = [...allServerIds]
    .sort()
    .map((serverId) => ({
      serverId,
      toolCount: serverToolCounts.get(serverId) ?? 0,
      hasResources: resourceListServers.has(serverId) || resourceReadServers.has(serverId),
      hasPrompts: promptListServers.has(serverId) || promptGetServers.has(serverId),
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
  grants?: readonly CapabilityGrant[],
): Promise<{
  tools: ToolDefinition[];
  servers: McpDiscoveredServerSummary[];
}> {
  const { tools, servers } = await discoverMcpInternal(resources, options, false, grants);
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

const MAX_SEARCH_BYTES = 8_000;
const MAX_NAMESPACE_RESULTS = 50;
const MAX_ISSUED_REFERENCES = 512;

const invalid = (error: string): ToolExecOutcome => ({ kind: "done", ok: false, output: null, error });

/** Search and dispatch are fixed model tools; no search result mutates the model tool list. */
export async function createMcpExtension<
  TControl extends CommonControlState = CommonControlState,
>(
  resources: ResourceDiscoveryClient,
  options: McpExtensionOptions = {},
): Promise<McpHarnessExtension<TControl>> {
  let current = await discoverMcpInternal(resources, options);
  let grantSnapshot: readonly CapabilityGrant[] | undefined;
  const issued = new Map<string, { resource: string; binding: string }>();

  async function refresh(): Promise<InternalMcpDiscovery | null> {
    // Do not route using old grants, even if discovery is temporarily unavailable.
    try {
      const next = await discoverMcpInternal(resources, options, true, grantSnapshot);
      current = next;
      return next;
    } catch (error) {
      if (isCancelledError(error)) throw error;
      return null;
    }
  }

  // Validators only receive trusted host-discovered schemas, never schemas supplied by the model.
  const settings = { strict: false, ownProperties: true, addUsedSchema: false };
  const draft7 = new Ajv(settings);
  const draft2019 = new Ajv2019(settings);
  const draft2020 = new Ajv2020(settings);

  const search: ToolDefinition = {
    definition: {
      name: "tool_search",
      description: "List authorized MCP namespaces or search tools in one namespace. Call a match using call_capability with its tool_ref and arguments.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Tool name or keywords. Omit with namespace to browse its tools." },
          namespace: { type: "string", description: "Exact MCP namespace ID. Omit to search all authorized namespaces." },
          server: { type: "string", description: "Compatibility alias for namespace." },
          limit: { type: "integer", minimum: 1, maximum: 20 },
        },
        additionalProperties: false,
      },
    },
    readOnly: true,
    async execute(input) {
      const query = typeof input.query === "string" ? input.query.trim().slice(0, 500) : "";
      const namespace = typeof input.namespace === "string" ? input.namespace.trim() : "";
      const server = typeof input.server === "string" ? input.server.trim() : "";
      if (namespace && server && namespace !== server) return invalid("namespace and server must match");
      const scope = namespace || server;
      const requestedLimit = typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 5;
      const limit = Math.max(1, Math.min(20, Math.floor(requestedLimit)));
      const live = await refresh();
      if (!live) return invalid("MCP discovery is temporarily unavailable; try again.");

      if (!query && !scope) {
        const counts = new Map<string, number>();
        for (const entry of live.toolEntries) {
          if (entry.binding) counts.set(entry.serverId, (counts.get(entry.serverId) ?? 0) + 1);
        }
        const namespaces = live.servers.flatMap((s) => {
          const count = counts.get(s.serverId) ?? 0;
          return count || s.hasResources || s.hasPrompts
            ? [{ namespace: s.serverId, toolCount: count, resources: s.hasResources, prompts: s.hasPrompts }]
            : [];
        });
        return {
          kind: "done", ok: true,
          output: {
            namespaces: namespaces.slice(0, MAX_NAMESPACE_RESULTS),
            truncated: namespaces.length > MAX_NAMESPACE_RESULTS,
          },
        };
      }

      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const ranked = live.toolEntries.flatMap((entry) => {
        if (!entry.binding || (scope && entry.serverId !== scope)) return [];
        const def = entry.tool.definition;
        const text = [entry.serverId, entry.toolName, def.name, def.description].join(" ").toLowerCase();
        const hits = words.filter((word) => text.includes(word)).length;
        if (words.length && hits === 0) return [];
        const exact = query.toLowerCase() === entry.toolName.toLowerCase();
        return [{ entry, score: (exact ? 1000 : 0) + (hits === words.length ? 100 : 0) + hits }];
      }).sort((a, b) => b.score - a.score || a.entry.resource.localeCompare(b.entry.resource));

      const matched = [];
      let skipped = 0;
      let usedBytes = 0;
      for (const { entry } of ranked) {
        if (matched.length >= limit || !entry.binding) break;
        const spec = {
          namespace: entry.serverId,
          name: entry.toolName,
          description: (entry.tool.definition.description ?? "").slice(0, 500),
          inputSchema: entry.tool.definition.inputSchema,
        };
        const toolRef = randomUUID();
        const match = { tool_ref: toolRef, ...spec };
        const bytes = Buffer.byteLength(JSON.stringify(match)) + 1;
        if (bytes + usedBytes > MAX_SEARCH_BYTES) { skipped++; continue; }
        usedBytes += bytes;
        issued.set(toolRef, { resource: entry.resource, binding: entry.binding });
        if (issued.size > MAX_ISSUED_REFERENCES) {
          const oldest = issued.keys().next();
          if (!oldest.done) issued.delete(oldest.value);
        }
        matched.push(match);
      }
      return { kind: "done", ok: true, output: { matched, skippedBySchemaBudget: skipped } };
    },
  };

  const dispatch: ToolDefinition = {
    definition: {
      name: "call_capability",
      description: "Call a discovered MCP tool using the tool_ref returned by tool_search. The Kernel still applies permissions and approvals.",
      inputSchema: {
        type: "object",
        properties: {
          tool_ref: { type: "string" },
          arguments: { type: "object", additionalProperties: true },
        },
        required: ["tool_ref", "arguments"],
        additionalProperties: false,
      },
    },
    streamOnTrapResume: true,
    normalizeTrapResult: normalizeMcpInvokeReply,
    async execute(input, ctx) {
      const args = input.arguments;
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.hasOwn(args, MCP_BINDING_ARG)) {
        return invalid("call_capability requires an arguments object without reserved fields");
      }
      const ref = typeof input.tool_ref === "string" ? input.tool_ref : "";
      const target = issued.get(ref);
      if (!target) return invalid("Unknown or expired MCP tool_ref; call tool_search again.");
      const live = await refresh();
      if (!live) return invalid("MCP discovery is temporarily unavailable; try again.");
      const entry = live.toolEntries.find((item) =>
        item.resource === target.resource && item.binding === target.binding,
      );
      if (!entry) {
        issued.delete(ref);
        return invalid("MCP tool is no longer available or its binding changed; call tool_search again.");
      }

      const schema = entry.tool.definition.inputSchema;
      try {
        const dialect = schema.$schema;
        const validator = typeof dialect === "string" && dialect.includes("draft/2019-09")
          ? draft2019
          : typeof dialect === "string" && dialect.includes("draft-07") ? draft7 : draft2020;
        if (schema.$async === true) return invalid("Asynchronous MCP input schemas are not supported.");
        try {
          const validate = validator.compile(schema);
          if (!validate(args)) return invalid("Arguments do not match MCP input schema: " +
            validator.errorsText(validate.errors).slice(0, 400));
        } finally {
          validator.removeSchema(schema);
        }
      } catch {
        return invalid("MCP input schema could not be validated.");
      }
      return entry.tool.execute(args as Record<string, unknown>, ctx);
    },
  };

  // Keep the existing Resource/Prompt verbs, but never bake changing server enums into model tools.
  const metaTools = options.includeResourceAndPromptTools === false ? [] :
    buildMetaTools(new Set(), new Set(), new Set(), new Set(), true).map((prototype): ToolDefinition => ({
      definition: prototype.definition,
      async execute(input, ctx) {
        const live = await refresh();
        if (!live) return invalid("MCP discovery is temporarily unavailable; try again.");
        const target = live.metaTools.find((item) => item.definition.name === prototype.definition.name);
        if (!target) return invalid("No authorized MCP namespace offers this operation.");
        return target.execute(input, ctx);
      },
    }));

  const tools = [search, dispatch, ...metaTools];
  return {
    name: "mcp",
    order: options.order ?? 50,
    tools,
    get servers() { return current.servers; },
    hasToolSearch: true,
    get deferredCount() { return current.toolEntries.filter((item) => item.binding).length; },
    async refresh(grants) {
      if (grants) grantSnapshot = grants;
      await refresh();
    },
  };
}
