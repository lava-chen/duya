import { codeModeReadScope } from "../extensions/code-mode/policy.js";
import type { CodeModeHost } from "../extensions/code-mode/types.js";
import type { Ajv, ValidateFunction } from "ajv";
import type { JsonValue } from "@duya-ai/protocol";
import { UI_EVENTS, type CodingControlState, type CommonControlState } from "../../protocol.js";
import { isCodingConversationHistoryTool } from "../tools/conversation-history.js";
import { DEFAULT_ARTIFACT_DIR, writeToolArtifact } from "../tools/output-limit.js";
import type { RuntimeHandle, ToolDefinition, ToolExecOutcome, ToolInvokeContext, ToolUiContext } from "../extensions/types.js";
import type { ToolBatchCall, ToolLookup } from "./tools.js";

type DiscoverableLookup = ToolLookup & {
  list?(): readonly ToolDefinition[];
  policyAllowsName?(name: string): boolean;
};

export interface ToolExecutionScope {
  readonly kernel: ToolInvokeContext["kernel"];
  readonly fs: NonNullable<ToolInvokeContext["fs"]>;
  readonly signal: AbortSignal;
}
export interface ToolInvocationOptions {
  readonly toolCallId: string;
  readonly assistantEntryId?: string;
  readonly idempotencyKey: string;
  readonly onStart?: (callId: string) => void;
  readonly scope?: ToolExecutionScope;
}
export interface ToolDescriptor {
  readonly tool_ref: string;
  readonly name: string;
  readonly namespace: "builtin";
  readonly description: string;
}
export interface ToolDescription extends ToolDescriptor {
  readonly declaration: string;
}
export interface ToolInvoker {
  search(query: string, namespace?: string): ToolDescriptor[];
  describe(ref: string): ToolDescription | undefined;
  invoke(ref: string, args: Record<string, unknown>, context: ToolInvocationOptions): Promise<ToolExecOutcome | undefined>;
}

const validators = new WeakMap<object, ValidateFunction>();
const descriptions = new WeakMap<ToolDefinition, ToolDescription>();
let ajvPromise: Promise<Ajv> | undefined;

function getAjv(): Promise<Ajv> {
  return (ajvPromise ??= import("ajv").then(
    ({ Ajv }) => new Ajv({ strict: false, ownProperties: true, addUsedSchema: false }),
  ));
}

async function validate(tool: ToolDefinition, args: Record<string, unknown>): Promise<string | undefined> {
  const schema = tool.definition.inputSchema;
  if (!schema || typeof schema !== "object") return "Tool schema unavailable";
  try {
    let validator = validators.get(schema);
    if (!validator) {
      const ajv = await getAjv();
      validator = validators.get(schema);
      if (!validator) {
        validator = ajv.compile(schema);
        validators.set(schema, validator);
      }
    }
    if (!validator(args)) {
      const error = validator.errors?.[0];
      return ("Invalid tool arguments" + (error ? ` at ${error.instancePath || "/"}: ${error.message ?? "schema mismatch"}` : "")).slice(0, 240);
    }
  } catch { return "Tool schema could not be validated"; }
}

function tsType(value: unknown, depth = 0): string {
  if (depth >= 6 || !value || typeof value !== "object" || Array.isArray(value)) return "unknown";
  const schema = value as Record<string, unknown>;
  if (Array.isArray(schema.enum) && schema.enum.length)
    return schema.enum.slice(0, 32).map(x => JSON.stringify(x)).join(" | ");
  if ("const" in schema) return JSON.stringify(schema.const) ?? "unknown";
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union) && union.length) return union.slice(0, 16).map(s => tsType(s, depth + 1)).join(" | ");
  switch (schema.type) {
    case "integer": case "number": return "number";
    case "boolean": case "string": case "null": return schema.type;
    case "array": return `Array<${tsType(schema.items, depth + 1)}>`;
    case "object": {
      if (!schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) return "Record<string, unknown>";
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const fields = Object.entries(schema.properties).slice(0, 64)
        .map(([key, field]) => `${JSON.stringify(key)}${required.has(key) ? "" : "?"}: ${tsType(field, depth + 1)}`);
      return `{ ${fields.join("; ")} }`;
    }
    default: return "unknown";
  }
}

export function describeBuiltinTool(tool: ToolDefinition): ToolDescription {
  const previous = descriptions.get(tool);
  if (previous) return previous;
  const name = tool.definition.name;
  const tool_ref = `builtin:${name}`;
  const description: ToolDescription = {
    tool_ref, name, namespace: "builtin", description: tool.definition.description ?? "",
    declaration: `tools.call(${JSON.stringify(tool_ref)}, args: ${tsType(tool.definition.inputSchema)}): Promise<unknown>`,
  };
  descriptions.set(tool, description);
  return description;
}

export function createToolInvoker<TControl extends CommonControlState>(
  rt: RuntimeHandle<TControl>, registry: DiscoverableLookup,
  options: { readonly allowed?: (tool: ToolDefinition) => boolean; readonly validateSchema?: boolean; readonly namespacedRefs?: boolean } = {},
): ToolInvoker {
  function resolve(ref: string): ToolDefinition | undefined {
    if (options.validateSchema && registry.policyAllowsName?.(ref) === false) return undefined;
    const tool = registry.get(ref);
    return tool && (!options.allowed || options.allowed(tool)) ? tool : undefined;
  }
  const fromRef = (ref: string) => options.namespacedRefs
    ? ref.startsWith("builtin:") ? ref.slice(8) : "" : ref;
  return {
    search(query, namespace) {
      if (namespace !== undefined && namespace !== "builtin") return [];
      const terms = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
      return (registry.list?.() ?? []).filter(tool => {
        const haystack = `${tool.definition.name} ${tool.definition.description ?? ""}`.toLowerCase();
        return resolve(tool.definition.name) === tool && terms.every(term => haystack.includes(term));
      }).map(tool => {
        const { tool_ref, name, namespace: ns, description } = describeBuiltinTool(tool);
        return { tool_ref, name, namespace: ns, description };
      });
    },
    describe(ref) {
      const tool = resolve(fromRef(ref));
      return tool ? describeBuiltinTool(tool) : undefined;
    },
    async invoke(ref, args, context) {
      const tool = resolve(fromRef(ref));
      if (!tool) return undefined;
      const error = options.validateSchema ? await validate(tool, args) : undefined;
      if (error) return { kind: "done", ok: false, output: null, error };
      const allowed = context.scope ? undefined : codeModeReadScope(tool);
      const codeMode: CodeModeHost | undefined = allowed && context.assistantEntryId ? {
        invoker: createToolInvoker(rt, registry, { allowed, namespacedRefs: true, validateSchema: true }),
        kernel: rt.kernel,
        signal: rt.abortSignal,
        assistantEntryId: context.assistantEntryId,
        outerCallId: context.toolCallId,
        isAllowed: () => resolve(tool.definition.name) === tool,
        commit: async entries => { await rt.commit({ appendEntries: entries }); },
        emit: event => rt.emit(event),
        cancelTraps: ids => rt.cancelTraps(ids),
        spillResult: async (json) => {
          const path = await writeToolArtifact(
            rt as unknown as RuntimeHandle<CodingControlState>,
            DEFAULT_ARTIFACT_DIR,
            `${context.toolCallId}_result`,
            json,
          );
          return path ?? null;
        },
      } : undefined;
      return executeTool(rt, tool, { toolCallId: context.toolCallId, toolName: tool.definition.name, input: args }, { ...context, codeMode });
    },
  };
}

/**
 * Executes a single tool invocation with deterministic idempotency key and
 * ephemeral delta forwarding.
 */
export async function executeTool<TControl extends CommonControlState>(
  rt: RuntimeHandle<TControl>,
  tool: ToolDefinition,
  call: ToolBatchCall,
  options: {
    idempotencyKey: string;
    onStart?: (callId: string) => void;
    scope?: ToolExecutionScope;
    codeMode?: CodeModeHost;
  },
): Promise<ToolExecOutcome> {
  const scope = options.scope;
  scope?.signal.throwIfAborted();
  let activeCallId: string | undefined;
  const ui: ToolUiContext = {
    async setWidget(key, content, widgetOpts) {
      await rt.emit({
        topic: UI_EVENTS.WIDGET,
        payload: {
          key,
          ...(widgetOpts?.placement ? { placement: widgetOpts.placement } : {}),
          content,
        },
      });
    },
    async setStatus(key, text) {
      await rt.emit({
        topic: UI_EVENTS.STATUS,
        payload: { key, text },
      });
    },
    async notify(message, level) {
      await rt.emit({
        topic: UI_EVENTS.NOTIFY,
        payload: { message, ...(level ? { level } : {}) },
      });
    },
  };
  return tool.execute(call.input, {
    kernel: scope?.kernel ?? rt.kernel,
    idempotencyKey: options.idempotencyKey,
    actorId: rt.actorId,
    ...(options.codeMode ? { codeMode: options.codeMode } : {}),
    controlState: rt.state,
    ...(!scope && isCodingConversationHistoryTool(tool) ? { conversationHistory: {
      actorId: rt.actorId, headEntryId: rt.headEntryId, baseEntryId: rt.baseEntryId,
      readEntries: (query) => rt.readEntries(query),
    } } : {}),
    toolCallId: call.toolCallId,
    fs: scope?.fs ?? rt.fs,
    resources: scope ? undefined : rt.resources,
    abortSignal: scope?.signal ?? rt.abortSignal,
    mounts: rt.mounts,
    workspace: rt.workspace,
    spawnAttenuated: scope ? undefined : (spec) => rt.spawnAttenuated(spec),
    ui: scope ? undefined : ui,
    onStart: (callId) => {
      activeCallId = callId;
      options.onStart?.(callId);
    },
    onDelta: scope ? undefined : (data: JsonValue) => {
      // Best-effort ephemeral telemetry; never crash the actor on emit rejection.
      void rt.emit({
        topic: "tool.delta",
        ...(activeCallId ? { correlationId: activeCallId } : {}),
        coalesce: true,
        payload: {
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          data,
        },
      }).catch(() => {});
    },
    emit: scope ? undefined : (event) => rt.emit(event),
  });
}
