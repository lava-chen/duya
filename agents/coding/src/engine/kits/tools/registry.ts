import type { ModelToolDef } from "@duya/ai/schema";
import type { ResourceDiscoveryClient } from "@duya-ai/harness-sdk";
import type { JsonValue, ResourceDescriptor } from "@duya-ai/protocol";
import {
  isCancelledError,
  type HarnessExtension,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../../extensions/types.js";
import type { CommonControlState } from "../../../protocol.js";

/**
 * Deterministically orders extensions by `(order ?? 100, name)` so tool definitions
 * and pinned system prefixes remain byte-identical across turns and restarts.
 */
export function sortExtensions<TControl extends CommonControlState>(
  extensions: ReadonlyArray<HarnessExtension<TControl>>,
): HarnessExtension<TControl>[] {
  return [...extensions].sort((a, b) => {
    const orderDiff = (a.order ?? 100) - (b.order ?? 100);
    return orderDiff !== 0 ? orderDiff : a.name.localeCompare(b.name);
  });
}

/**
 * Registry holding built-in, extension-provided, and resource-discovered tools.
 * Supports freezing the static prefix and append-only deferred tool activation
 * so mid-session tool discovery does not invalidate the KV-cache prefix.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  private staticCount: number | null = null;
  private extensionTools = new Map<string, ToolDefinition>();
  private originalTools = new Map<string, ToolDefinition | undefined>();
  private policy: () => ((tool: ToolDefinition) => boolean) | undefined = () => undefined;
  private isVisible: (tool: ToolDefinition) => boolean = () => true;
  /**
   * Tool definitions sent to the model, snapshotted at the first call of the
   * session. Subsequent requests keep the relative order of visible tools.
   */
  private sessionToolDefs: ModelToolDef[] | null = null;
  /** Length of the initial session snapshot (the frozen static prefix). */
  private sessionStaticNames = new Set<string>();

  setVisibility(predicate: (tool: ToolDefinition) => boolean): void {
    this.isVisible = predicate;
  }

  setToolPolicy(policy: () => ((tool: ToolDefinition) => boolean) | undefined): void {
    this.policy = policy;
  }

  hasToolPolicy(): boolean {
    return this.policy() !== undefined;
  }

  policyAllowsName(name: string): boolean {
    const policy = this.policy();
    if (!policy) return true;
    const tool = this.tools.get(name);
    return tool !== undefined && policy(tool);
  }

  register(tool: ToolDefinition): void {
    if (this.staticCount !== null) {
      throw new Error(
        `Cannot register static tool '${tool.definition.name}' after static prefix is frozen`,
      );
    }
    this.tools.set(tool.definition.name, tool);
  }

  registerAll(tools: ReadonlyArray<ToolDefinition>): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  registerFromExtensions<TControl extends CommonControlState>(
    extensions: ReadonlyArray<HarnessExtension<TControl>>,
  ): void {
    if (this.staticCount !== null) throw new Error("Extension tools must be registered before freezing the static prefix");
    this.refreshExtensionTools(extensions);
  }

  /** Refresh snapshots from live extensions while retaining the cache order. */
  refreshExtensionTools<TControl extends CommonControlState>(
    extensions: ReadonlyArray<HarnessExtension<TControl>>,
  ): void {
    const current = new Map<string, ToolDefinition>();
    for (const extension of sortExtensions(extensions)) {
      const tools = [...(extension.tools ?? [])].sort((a, b) => a.definition.name.localeCompare(b.definition.name));
      for (const tool of tools) current.set(tool.definition.name, tool);
    }
    for (const name of this.extensionTools.keys()) {
      if (current.has(name)) continue;
      const original = this.originalTools.get(name);
      if (original) this.tools.set(name, original);
      else this.tools.delete(name);
      this.originalTools.delete(name);
    }
    for (const [name, tool] of current) {
      if (!this.extensionTools.has(name)) this.originalTools.set(name, this.tools.get(name));
      this.tools.set(name, tool);
    }
    this.extensionTools = current;
  }

  /**
   * Freezes the current ordered tools as the cacheable static prefix.
   * Further static `register*` calls throw; use `activateDeferred` to append at the tail.
   */
  freezeStaticPrefix(): void {
    if (this.staticCount === null) {
      this.staticCount = this.tools.size;
    }
  }

  /**
   * Appends deferred tools at the end of the registry without mutating or reordering
   * existing entries, preserving the frozen KV-cache prefix.
   */
  activateDeferred(tools: ReadonlyArray<ToolDefinition>): number {
    let added = 0;
    for (const tool of tools) {
      if (this.tools.has(tool.definition.name)) continue;
      this.tools.set(tool.definition.name, tool);
      added++;
    }
    return added;
  }

  /**
   * Index of the last tool belonging to the frozen static prefix, or `-1` when empty.
   * Measured in the session-stable list returned by `modelToolDefs()`, so the
   * cache breakpoint on the tools prefix does not move when visibility changes.
   */
  staticPrefixEndIndex(): number {
    // Snapshot the session list first so the boundary is measured in the same
    // coordinates as the tools actually sent to the model.
    if (this.hasToolPolicy()) return this.list().length - 1;
    const definitions = this.modelToolDefs();
    const firstDeferred = definitions.findIndex(tool => !this.sessionStaticNames.has(tool.name));
    return (firstDeferred < 0 ? definitions.length : firstDeferred) - 1;
  }

  get(name: string): ToolDefinition | undefined {
    const tool = this.tools.get(name);
    return tool && this.isVisible(tool) && this.policyAllowsName(name) ? tool : undefined;
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  allowsModelDefinition(name: string): boolean {
    return (this.hasToolPolicy() || this.tools.has(name)) ? this.has(name) : true;
  }

  list(): ToolDefinition[] {
    const policy = this.policy();
    return [...this.tools.values()].filter(tool => this.isVisible(tool) && (!policy || policy(tool)));
  }

  /**
   * Tool definitions sent to the model. The first call snapshots the currently
   * visible tools; later calls only append tools that became visible since, at
   * the tail. Retained tools keep their original order, revoked tools disappear,
   * and revised tools expose their current schema.
   */
  modelToolDefs(): ModelToolDef[] {
    const visible = this.list().map((t) => t.definition);
    // A stricter mode must never expose the normal schema or overwrite its snapshot.
    if (this.hasToolPolicy()) return visible;
    if (this.sessionToolDefs === null) {
      this.sessionToolDefs = visible;
      this.sessionStaticNames = new Set(visible.map(tool => tool.name));
      return [...this.sessionToolDefs];
    }
    const active = new Map(visible.map(def => [def.name, def]));
    const ordered = this.sessionToolDefs.flatMap(def => {
      const current = active.get(def.name);
      active.delete(def.name);
      return current ? [current] : [];
    });
    this.sessionToolDefs = [...ordered, ...active.values()];
    return [...this.sessionToolDefs];
  }
}

export interface DiscoverResourceToolsOptions {
  prefix?: string;
  excludeResources?: string[];
  includeModels?: boolean;
  toolNameFormatter?: (desc: ResourceDescriptor) => string;
}

function defaultToolName(desc: ResourceDescriptor): string {
  const resourcePart = desc.resource
    .replace(/^\/+/, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_");
  const actionPart = desc.action.replace(/[^a-zA-Z0-9_-]+/g, "_");
  return resourcePart ? `${resourcePart}_${actionPart}` : actionPart;
}

function normalizeSchema(schema: JsonValue): Record<string, unknown> {
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    return schema as Record<string, unknown>;
  }
  return { type: "object", properties: {} };
}

/**
 * Queries `resources.list()` and automatically adapts Kernel-exposed capabilities
 * (e.g. MCP servers or custom providers) into invokable `ToolDefinition`s.
 */
export async function discoverResourceTools(
  resources: ResourceDiscoveryClient,
  options: DiscoverResourceToolsOptions = {},
): Promise<ToolDefinition[]> {
  const excluded = new Set(options.excludeResources ?? ["/fs", "/process"]);
  const descriptors = await resources.list(options.prefix);
  const discovered: ToolDefinition[] = [];

  for (const desc of descriptors) {
    if (excluded.has(desc.resource)) continue;
    if (!options.includeModels && desc.resource.startsWith("/models/")) continue;

    const name = options.toolNameFormatter
      ? options.toolNameFormatter(desc)
      : defaultToolName(desc);

    discovered.push({
      definition: {
        name,
        description:
          desc.description ?? `Invoke ${desc.resource} action ${desc.action}`,
        inputSchema: normalizeSchema(desc.args_schema),
      },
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
          return {
            kind: "done",
            callId: res.call_id,
            ok: true,
            output: res.output,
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
    });
  }

  return discovered;
}
