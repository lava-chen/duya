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
import type { JsonValue } from "@duya/protocol";
import type { CodingControlState, CodingPendingToolCall } from "../../protocol.js";
import { applyCodingOutputLimit, type OutputLimitOptions } from "../tools/output-limit.js";

import { processStartedEntry } from "./process-inbox.js";
import { recordSpawns, SUBAGENT_WAIT_REASON, waitResult, waitTarget } from "./subagent-inbox.js";

export interface RunCodingToolBatchOptions {
  readonly assistantEntryId: string;
  readonly registry: ToolLookup;
  readonly extensions?: ReadonlyArray<HarnessExtension<CodingControlState>>;
  readonly preResolvedEffects?: ReadonlyMap<string, PreResolvedToolEffect>;
  readonly outputLimit?: OutputLimitOptions;
  readonly collectMultipleTraps?: boolean;
  readonly trapBarrierMode?: "all" | "any";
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
    onCallStart: (callId) => options.onCallStart?.(callId),
  });

  const extensions = options.extensions ?? rt.extensions;
  const finalizedResults: ToolExecResult[] = [];
  for (const raw of batch.completed) {
    finalizedResults.push(
      await finalizeCodingToolResult(raw, rt, extensions, options.outputLimit),
    );
  }
  const completedEntries: DraftEntryInput[] = finalizedResults.flatMap(result => {
    const call = pendingCalls.find(candidate => candidate.toolCallId === result.toolCallId);
    const started = result.ok ? processStartedEntry(result.toolName, result.output, call?.input, Date.now()) : undefined;
    return started ? [toToolResultEntry(result), started] : [toToolResultEntry(result)];
  });
  const completedIds = new Set(finalizedResults.map((r) => r.toolCallId));
  const remainingCalls = pendingCalls.filter((tc) => !completedIds.has(tc.toolCallId));

  const nextState = recordSpawns(rt.state, finalizedResults);
  if (batch.suspended.length > 0) {
    const wait = batch.suspended[0]!;
    if (wait.reason === SUBAGENT_WAIT_REASON) {
      const actorId = waitTarget(wait.payload);
      const inbox = nextState.subagentInbox;
      const turnId = nextState.activeTurnId;
      const known = actorId && turnId && inbox?.children?.[actorId] === turnId;
      const receipt = known && actorId ? inbox?.results?.[actorId] : undefined;
      if (!known || receipt) {
        await rt.commit({
          controlState: { ...nextState, pendingToolCalls: remainingCalls.filter(call => call.toolCallId !== wait.toolCallId) },
          appendEntries: [...completedEntries, waitResult(wait.toolCallId, actorId, receipt)],
        });
        return rt.state.pendingToolCalls.length ? runCodingToolQueue(rt, options) : "done";
      }
      const outcome = await rt.parkWithOutcome({
        reason: SUBAGENT_WAIT_REASON,
        waitForChild: { actorId, correlationId: `coding.wait:${actorId}` },
        patch: {
          controlState: { ...nextState, pendingToolCalls: remainingCalls,
            subagentInbox: { ...inbox, wait: { actorId, turnId, toolCallId: wait.toolCallId } } },
          appendEntries: completedEntries,
        },
      });
      return outcome.status === "parked" ? "parked" : "yield";
    }
    const suspended = batch.suspended[0]!;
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
          ...nextState,
          phase: "awaiting_input",
          pendingToolCalls: remainingCalls,
          pendingTrap: null,
          pendingTraps: [],
          pendingInteraction,
        },
        appendEntries: [...completedEntries, interactionEntry],
      },
    });
    return outcome.status === "parked" ? "parked" : "yield";
  }

  if (batch.pendingTraps.length > 0) {
    const traps: ToolPendingTrap[] = batch.pendingTraps;
    const mode = options.trapBarrierMode ?? "all";
    const outcome = await rt.parkForTraps(traps, {
      mode,
      patch: {
        controlState: {
          ...nextState,
          phase: "awaiting_trap",
          pendingToolCalls: remainingCalls,
          pendingTrap: traps[0]!,
          pendingTraps: traps,
          trapBarrierMode: mode,
        },
        appendEntries: completedEntries,
      },
    });
    return outcome.status === "parked" ? "parked" : "yield";
  }

  // All tool calls in this batch finished cleanly.
  await rt.commit({
    controlState: {
      ...nextState,
      pendingToolCalls: remainingCalls,
      pendingTrap: null,
      pendingTraps: [],
    },
    appendEntries: completedEntries,
  });

  return "done";
}
