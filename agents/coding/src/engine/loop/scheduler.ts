import {
  executeToolBatch,
  UI_EVENTS,
  type DraftEntryInput,
  type HarnessExtension,
  type PendingInteraction,
  type PreResolvedToolEffect,
  type RuntimeHandle,
  type ToolBatchCall,
  type ToolExecResult,
  type ToolLookup,
  type ToolPendingTrap,
} from "../shared.js";
import type { JsonValue } from "@duya-ai/protocol";
import type { CodingControlState, CodingPendingToolCall } from "../../protocol.js";
import { applyCodingOutputLimit, type OutputLimitOptions } from "../tools/output-limit.js";
import { turnTransition } from "../../turn-state.js";
import { parseAgentWait } from "../tools/agents.js";
import { resolveCodingProcessResult } from "./process-inbox.js";
import { recoverSubagentResult } from "../subagents/results.js";

export interface RunCodingToolBatchOptions {
  readonly assistantEntryId: string;
  readonly registry: ToolLookup;
  readonly extensions?: ReadonlyArray<HarnessExtension<CodingControlState>>;
  readonly preResolvedEffects?: ReadonlyMap<string, PreResolvedToolEffect>;
  readonly outputLimit?: OutputLimitOptions;
  readonly collectMultipleTraps?: boolean;
  readonly trapBarrierMode?: "all" | "any";
  readonly endAfterTool?: (toolCallId: string) => boolean;
  readonly onCallStart?: (callId: string) => void;
}

export async function finalizeCodingToolResult(
  initial: ToolExecResult,
  rt: RuntimeHandle<CodingControlState>,
  extensions: ReadonlyArray<HarnessExtension<CodingControlState>>,
  outputLimit?: OutputLimitOptions,
): Promise<ToolExecResult> {
  let current = await applyCodingOutputLimit(initial, rt, outputLimit);
  for (const ext of extensions) {
    if (ext.hooks?.afterToolResult) {
      try {
        current = await ext.hooks.afterToolResult(current, rt);
      } catch {
        // Isolate hook failures so subsequent extensions still see the latest valid result.
      }
    }
  }
  return current;
}

export function toToolResultEntry(result: ToolExecResult): DraftEntryInput {
  return {
    kind: "conversation.tool_result",
    data: {
      kind: "conversation.tool_result",
      ...(result.callId ? { sourceCallId: result.callId } : {}),
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      ok: result.ok,
      output: result.output,
      ...(result.error ? { error: result.error } : {}),
      ...(result.offloadedPath ? { offloadedPath: result.offloadedPath } : {}),
    },
  };
}

/**
 * Executes Coding Agent's pending tool queue with:
 * - Parallel read-only tool batches (`read`, `grep`, `glob`);
 * - Deterministic idempotency reuse via `preResolvedEffects`;
 * - Generic interaction suspension (`awaiting_input`) without tool-specific branches;
 * - Partial-completion atomic persistence before parking on single or multi-trap barriers.
 */
export async function runCodingToolQueue(
  rt: RuntimeHandle<CodingControlState>,
  options: RunCodingToolBatchOptions,
): Promise<"done" | "parked" | "yield"> {
  const pendingCalls: CodingPendingToolCall[] = [...rt.state.pendingToolCalls];
  if (pendingCalls.length === 0) return "done";

  const batchCalls: ToolBatchCall[] = pendingCalls.map((tc) => ({
    toolCallId: tc.toolCallId,
    toolName: tc.toolName,
    input: tc.input,
  }));

  const batch = await executeToolBatch(rt, batchCalls, options.registry, {
    assistantEntryId: options.assistantEntryId,
    preResolvedEffects: options.preResolvedEffects,
    parallelReadOnly: true,
    collectMultipleTraps: options.collectMultipleTraps !== false,
    endAfterTool: options.endAfterTool,
    onCallStart: (callId) => options.onCallStart?.(callId),
    onToolComplete: result => resolveCodingProcessResult(rt, result,
      pendingCalls.find(call => call.toolCallId === result.toolCallId)?.input, options.assistantEntryId),
  });

  const extensions = options.extensions ?? rt.extensions;
  const finalizedResults: ToolExecResult[] = [];
  for (const raw of batch.completed) {
    finalizedResults.push(
      await finalizeCodingToolResult(raw, rt, extensions, options.outputLimit),
    );
  }
  const completedEntries: DraftEntryInput[] = finalizedResults.map(toToolResultEntry);
  const completedIds = new Set(finalizedResults.map((r) => r.toolCallId));
  const remainingCalls = pendingCalls.filter((tc) => !completedIds.has(tc.toolCallId));
  const turnId = rt.state.activeTurnId;
  const managed = new Set(turnId ? rt.state.managedChildren?.[turnId] ?? [] : []);
  const childAgents = { ...rt.state.childAgents };
  for (const result of finalizedResults) {
    if (!result.ok || !["spawn_agent", "send_input"].includes(result.toolName) ||
        !result.output || typeof result.output !== "object" || Array.isArray(result.output)) continue;
    const id = (result.output as Record<string, unknown>).child_actor_id;
    if (typeof id === "string" && id) {
      managed.add(id);
      const output = result.output as Record<string, unknown>;
      const taskId = output.task_id;
      if (result.toolName === "spawn_agent" && typeof output.role === "string" &&
          (output.mode === "one_shot" || output.mode === "reusable") && typeof taskId === "string") {
        childAgents[id] = { role: output.role, mode: output.mode, taskId };
      } else if (result.toolName === "send_input" && childAgents[id] && typeof taskId === "string") {
        childAgents[id] = { ...childAgents[id]!, taskId };
      }
    }
  }
  const batchState = turnId && managed.size
    ? { ...rt.state, managedChildren: { ...rt.state.managedChildren, [turnId]: [...managed] }, childAgents }
    : rt.state;

  // A multi-trap batch may also reach a waiting tool before it yields.
  // Persist the issued approvals first; the not-yet-persisted wait can safely retry.
  if (batch.suspended.length > 0 && batch.pendingTraps.length === 0) {
    const suspended = batch.suspended[0]!;
    if (suspended.uiKind === "coding.wait_agent") {
      const request = parseAgentWait(suspended.payload);
      if (!request) throw new Error("Invalid persisted agent wait");
      const transition = turnTransition(batchState, rt.state.activeTurnId!, "waiting_for_actors");
      const outcome = await rt.parkForActors({
        childActorIds: request.targets.map((target) => target.child_actor_id),
        mode: request.mode,
        correlationId: suspended.id,
        messageCorrelations: Object.fromEntries(request.targets.map((target) => [target.child_actor_id, target.task_id])),
        patch: {
          controlState: { ...transition.controlState, phase: "running", pendingToolCalls: remainingCalls },
          appendEntries: [...completedEntries, transition.entry],
        },
      });
      if (outcome.status === "parked") return "parked";
      if (outcome.status === "interrupted") return "yield";
      const results = await Promise.all(outcome.results.map(async (child) => {
        const target = request.targets.find((item) => item.child_actor_id === child.child_actor_id)!;
        const result = await recoverSubagentResult(rt.kernel.actors, child.child_actor_id, target.task_id, {
          status: "failed", reason: `Child actor reached ${child.status} without a committed task result`,
        });
        return { child_actor_id: child.child_actor_id, ...result };
      }));
      const resumed = turnTransition(rt.state, rt.state.activeTurnId!, "executing_tools");
      await rt.commit({
        controlState: { ...resumed.controlState, pendingToolCalls: remainingCalls.filter(
          (call) => call.toolCallId !== suspended.toolCallId,
        ) },
        appendEntries: [toToolResultEntry({ toolCallId: suspended.toolCallId, toolName: suspended.toolName,
          ok: true, output: { results } }), resumed.entry],
      });
      return rt.state.pendingToolCalls.length ? runCodingToolQueue(rt, options) : "done";
    }
    const transition = turnTransition(batchState, rt.state.activeTurnId!, "waiting_for_interaction");
    const pendingInteraction: PendingInteraction = {
      id: suspended.id,
      uiKind: suspended.uiKind,
      assistantEntryId: options.assistantEntryId,
      toolCallId: suspended.toolCallId,
      toolName: suspended.toolName,
      payload: suspended.payload,
    };
    const interactionEntry: DraftEntryInput = {
      kind: "interaction.requested",
      data: {
        kind: "interaction.requested",
        assistantEntryId: options.assistantEntryId,
        id: suspended.id,
        uiKind: suspended.uiKind,
        toolCallId: suspended.toolCallId,
        toolName: suspended.toolName,
        payload: suspended.payload,
      },
    };
    await rt.emit({
      topic: UI_EVENTS.INTERACTION_REQUESTED,
      payload: pendingInteraction as unknown as JsonValue,
    });
    const outcome = await rt.parkWithOutcome({
      reason: suspended.reason,
      patch: {
        controlState: {
          ...transition.controlState,
          phase: "awaiting_input",
          pendingToolCalls: remainingCalls,
          pendingTrap: null,
          pendingTraps: [],
          pendingInteraction,
        },
        appendEntries: [...completedEntries, interactionEntry, transition.entry],
      },
    });
    return outcome.status === "parked" ? "parked" : "yield";
  }

  if (batch.pendingTraps.length > 0) {
    const transition = turnTransition(batchState, rt.state.activeTurnId!, "waiting_for_approval");
    const traps: ToolPendingTrap[] = batch.pendingTraps;
    const mode = options.trapBarrierMode ?? "all";
    const outcome = await rt.parkForTraps(traps, {
      mode,
      patch: {
        controlState: {
          ...transition.controlState,
          phase: "awaiting_trap",
          pendingToolCalls: remainingCalls,
          pendingTrap: traps[0]!,
          pendingTraps: traps,
          trapBarrierMode: mode,
        },
        appendEntries: [...completedEntries, transition.entry],
      },
    });
    return outcome.status === "parked" ? "parked" : "yield";
  }

  // All tool calls in this batch finished cleanly.
  await rt.commit({
    controlState: {
      ...batchState,
      pendingToolCalls: remainingCalls,
      pendingTrap: null,
      pendingTraps: [],
    },
    appendEntries: completedEntries,
  });

  return "done";
}
