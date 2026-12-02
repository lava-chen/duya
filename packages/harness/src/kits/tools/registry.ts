import type { ModelToolDef } from "@duya/ai/schema";
import type { JsonValue, ResourceDescriptor } from "@duya/protocol";
import {
  isCancelledError,
  type HarnessExtension,
  type ResourceDiscoveryClient,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../../extensions/types.js";
import type { CommonControlState } from "../../protocol.js";

/**
 * Registry holding built-in, extension-provided, and resource-discovered tools.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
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
    for (const ext of extensions) {
      if (ext.tools) {
        this.registerAll(ext.tools);
      }
    }
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  modelToolDefs(): ModelToolDef[] {
    return this.list().map((t) => t.definition);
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
