import { isCodingConversationHistoryTool } from "../tools/conversation-history.js";
import type { EffectIntentRecord, JsonValue } from "@duya-ai/protocol";
import type {
  RuntimeHandle,
  ToolDefinition,
  ToolExecOutcome,
  ToolExecResult,
  ToolUiContext,
} from "../extensions/types.js";
import { UI_EVENTS, type CommonControlState, type CommonPendingTrapRef } from "../../protocol.js";

/**
 * Deterministic idempotency key convention for tool calls, closing the
 * crash-recovery loop between `onUnresolvedEffects` and `executeToolBatch`.
 */
export function toolIdempotencyKey(assistantEntryId: string, toolCallId: string): string {
  return `tool:${assistantEntryId}:${toolCallId}`;
}

/**
 * Parses a deterministic tool idempotency key back into `{ assistantEntryId, toolCallId }`.
 */
export function parseToolIdempotencyKey(
  key: string,
): { assistantEntryId: string; toolCallId: string } | null {
  if (!key.startsWith("tool:")) return null;
  const rest = key.slice("tool:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  return {
    assistantEntryId: rest.slice(0, sep),
    toolCallId: rest.slice(sep + 1),
  };
}

export interface ToolBatchCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}

export interface ToolPendingTrap extends CommonPendingTrapRef {
  readonly assistantEntryId: string;
  readonly toolCallId: string;
  readonly toolName: string;
}

export interface PreResolvedToolEffect {
  readonly ok: boolean;
  readonly output: unknown;
  readonly error?: string;
  readonly callId?: string;
}

export interface ToolLookup {
  get(name: string): ToolDefinition | undefined;
}

export interface ExecuteToolBatchOptions {
  readonly assistantEntryId: string;
  /**
   * Optional map keyed by `toolIdempotencyKey(assistantEntryId, toolCallId)` from
   * `onUnresolvedEffects` / crash recovery so already-executed side-effecting tools
   * reuse their recorded outcome instead of replaying.
   */
  readonly preResolvedEffects?: ReadonlyMap<string, PreResolvedToolEffect>;
  /**
   * When true (default), consecutive `readOnly: true` tool calls execute in parallel
   * while non-readOnly calls act as ordered barriers.
   */
  readonly parallelReadOnly?: boolean;
  /**
   * When true, non-readOnly calls that return `trap_pending` continue scanning subsequent
   * trap-prone calls in the batch to collect a multi-trap barrier instead of stopping at
   * the first trap. Default: false (safe sequential barrier unless caller opts in).
   */
  readonly collectMultipleTraps?: boolean;
  readonly endAfterTool?: (toolCallId: string) => boolean;
  readonly onCallStart?: (callId: string, call: ToolBatchCall) => void;
  readonly onToolComplete?: (result: ToolExecResult) => void | Promise<void>;
}

export interface ToolBatchResult {
  readonly completed: ToolExecResult[];
  readonly pendingTraps: ToolPendingTrap[];
  readonly suspended: ToolSuspendedCall[];
  readonly skipped: ToolBatchCall[];
}

export interface ToolSuspendedCall {
  readonly id: string;
  readonly uiKind: string;
  readonly assistantEntryId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly reason: string;
  readonly background?: true;
  readonly payload: JsonValue;
}

/**
 * Extracts a `preResolvedEffects` lookup map from Kernel `EffectIntentRecord[]`
 * that already have a confirmed result payload.
 */
export function buildPreResolvedEffectsMap(
  effects: ReadonlyArray<EffectIntentRecord>,
): Map<string, PreResolvedToolEffect> {
  const map = new Map<string, PreResolvedToolEffect>();
  for (const eff of effects) {
    if (eff.status === "SETTLED") {
      map.set(eff.idempotency_key, {
        ok: true,
        output: eff.result,
      });
    } else if (eff.status === "FAILED") {
      map.set(eff.idempotency_key, {
        ok: false,
        output: null,
        error: eff.error?.message ?? "Effect failed before harness crash",
      });
    }
  }
  return map;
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
  },
): Promise<ToolExecOutcome> {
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
    kernel: rt.kernel,
    idempotencyKey: options.idempotencyKey,
    actorId: rt.actorId,
    controlState: rt.state,
    ...(isCodingConversationHistoryTool(tool) ? { conversationHistory: {
      actorId: rt.actorId, headEntryId: rt.headEntryId, baseEntryId: rt.baseEntryId,
      readEntries: (query) => rt.readEntries(query),
    } } : {}),
    toolCallId: call.toolCallId,
    fs: rt.fs,
    resources: rt.resources,
    abortSignal: rt.abortSignal,
    mounts: rt.mounts,
    workspace: rt.workspace,
    spawnAttenuated: (spec) => rt.spawnAttenuated(spec),
    ui,
    onStart: (callId) => {
      activeCallId = callId;
      options.onStart?.(callId);
    },
    onDelta: (data: JsonValue) => {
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
    emit: (event) => rt.emit(event),
  });
}

/**
 * Pure batch tool-execution primitive.
 *
 * - Runs consecutive `readOnly: true` tools concurrently when `parallelReadOnly` is enabled.
 * - Reuses `preResolvedEffects` by deterministic idempotency key to prevent duplicate side effects.
 * - Returns an explicit partial-completion structure `{ completed, pendingTraps, skipped }` so the
 *   agent decides how to persist completed results and park on single or multi-trap barriers.
 */
export async function executeToolBatch<TControl extends CommonControlState>(
  rt: RuntimeHandle<TControl>,
  calls: ReadonlyArray<ToolBatchCall>,
  registry: ToolLookup,
  options: ExecuteToolBatchOptions,
): Promise<ToolBatchResult> {
  const completed: ToolExecResult[] = [];
  const pendingTraps: ToolPendingTrap[] = [];
  const suspended: ToolSuspendedCall[] = [];
  const skipped: ToolBatchCall[] = [];
  const parallelReadOnly = options.parallelReadOnly !== false;
  const collectMultipleTraps = Boolean(options.collectMultipleTraps);

  async function runSingle(call: ToolBatchCall): Promise<
    | { kind: "result"; result: ToolExecResult }
    | { kind: "trap"; trap: ToolPendingTrap }
    | { kind: "suspend"; suspend: ToolSuspendedCall }
  > {
    const key = toolIdempotencyKey(options.assistantEntryId, call.toolCallId);
    const preResolved = options.preResolvedEffects?.get(key);
    if (preResolved) {
      const result: ToolExecResult = {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        ...(preResolved.callId ? { callId: preResolved.callId } : {}),
        ok: preResolved.ok,
        output: preResolved.output,
        ...(preResolved.error ? { error: preResolved.error } : {}),
      };
      await options.onToolComplete?.(result);
      return { kind: "result", result };
    }

    const tool = registry.get(call.toolName);
    if (!tool) {
      const result: ToolExecResult = {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        ok: false,
        output: null,
        error: `unknown tool: ${call.toolName}`,
      };
      await options.onToolComplete?.(result);
      return { kind: "result", result };
    }

    const outcome = await executeTool(rt, tool, call, {
      idempotencyKey: key,
      onStart: (callId) => options.onCallStart?.(callId, call),
    });

    if (outcome.kind === "trap_pending") {
      return {
        kind: "trap",
        trap: {
          trapId: outcome.trapId,
          idempotencyKey: outcome.idempotencyKey,
          assistantEntryId: options.assistantEntryId,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          resource: outcome.resource,
          action: outcome.action,
          args: outcome.args,
        },
      };
    }

    if (outcome.kind === "suspend") {
      return {
        kind: "suspend",
        suspend: {
          id: outcome.id ?? `int_${call.toolCallId}`,
          uiKind: outcome.uiKind,
          assistantEntryId: options.assistantEntryId,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          reason: outcome.reason,
          ...(outcome.background ? { background: true } : {}),
          payload: outcome.payload,
        },
      };
    }

    const result: ToolExecResult = {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      ...(outcome.callId ? { callId: outcome.callId } : {}),
      ok: outcome.ok,
      output: outcome.output,
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    await options.onToolComplete?.(result);
    return { kind: "result", result };
  }

  let i = 0;
  while (i < calls.length) {
    const current = calls[i]!;
    const currentTool = registry.get(current.toolName);

    // Group consecutive readOnly tools for concurrent execution.
    if (parallelReadOnly && currentTool?.readOnly) {
      const group: ToolBatchCall[] = [];
      while (i < calls.length) {
        const candidate = calls[i]!;
        const candidateTool = registry.get(candidate.toolName);
        if (!candidateTool?.readOnly) break;
        group.push(candidate);
        i++;
      }

      const settled = await Promise.all(group.map((call) => runSingle(call)));
      let groupHadTrap = false;
      let groupHadSuspend = false;
      for (const item of settled) {
        if (item.kind === "result") completed.push(item.result);
        else if (item.kind === "trap") {
          pendingTraps.push(item.trap);
          groupHadTrap = true;
        } else {
          suspended.push(item.suspend);
          groupHadSuspend = true;
        }
      }
      if (groupHadSuspend || (groupHadTrap && !collectMultipleTraps)) {
        skipped.push(...calls.slice(i));
        break;
      }
      continue;
    }

    // Serial execution for side-effecting or unknown tools.
    const item = await runSingle(current);
    i++;
    if (item.kind === "result") {
      completed.push(item.result);
      if (item.result.ok && options.endAfterTool?.(current.toolCallId)) {
        for (const call of calls.slice(i)) {
          completed.push({toolCallId:call.toolCallId,toolName:call.toolName,ok:false,output:null,
            error:"Skipped after the turn ended"});
        }
        break;
      }
    } else if (item.kind === "suspend") {
      suspended.push(item.suspend);
      skipped.push(...calls.slice(i));
      break;
    } else {
      pendingTraps.push(item.trap);
      if (!collectMultipleTraps) {
        skipped.push(...calls.slice(i));
        break;
      }
    }
  }

  return { completed, pendingTraps, suspended, skipped };
}
