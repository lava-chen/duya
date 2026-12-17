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
import {
  CODING_APPROVAL_UI_KIND,
  type CodingApprovalPayload,
  type CodingControlState,
  type CodingPendingToolCall,
} from "../../protocol.js";
import { evaluateToolPermission } from "../../permissions/evaluator.js";
import { applyCodingOutputLimit, isShellPreviewTool, shellPreviewChars, type OutputLimitOptions } from "../tools/output-limit.js";
import { deliveredFileEntry } from "../tools/deliver-file.js";
import { invalidateSearchProgress } from "../tools/search-progress.js";
import { turnTransition } from "../../turn-state.js";
import { parseAgentWait } from "../tools/agents.js";
import { resolveCodingProcessResult, validJobId } from "./process-inbox.js";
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

const SHELL_TURN_PREVIEW_CHARS = 14_000;
export function turnShellPreview(state: CodingControlState): { turnId: string; chars: number } | undefined {
  if (!state.activeTurnId) return undefined;
  return { turnId: state.activeTurnId, chars: state.shellPreview?.turnId === state.activeTurnId ? state.shellPreview.chars : 0 };
}

export async function finalizeCodingToolResult(
  initial: ToolExecResult,
  rt: RuntimeHandle<CodingControlState>,
  extensions: ReadonlyArray<HarnessExtension<CodingControlState>>,
  outputLimit?: OutputLimitOptions,
  shellPreview?: { chars: number },
): Promise<ToolExecResult> {
  let current = await applyCodingOutputLimit(initial, rt, outputLimit,
    shellPreview ? SHELL_TURN_PREVIEW_CHARS - shellPreview.chars : undefined);
  for (const ext of extensions) {
    if (ext.hooks?.afterToolResult) {
      try {
        current = await ext.hooks.afterToolResult(current, rt);
      } catch {
        // Isolate hook failures so subsequent extensions still see the latest valid result.
      }
    }
  }
  if (shellPreview && isShellPreviewTool(current.toolName)) shellPreview.chars += shellPreviewChars(current.output);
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
      ...(result.mcpTarget ? { mcpTarget: result.mcpTarget } : {}),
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
    beforeExecute: (call, tool) => {
      if (rt.state.approvedOnceToolCallId === call.toolCallId) {
        return undefined;
      }
      const permState = rt.state.permissions ?? { mode: "auto", sessionRules: [], persistedRules: [] };
      const command = call.toolName === "bash" && typeof call.input.command === "string"
        ? call.input.command
        : call.toolName === "process" && typeof call.input.program === "string"
          ? [call.input.program, ...(Array.isArray(call.input.args) ? call.input.args.filter((a): a is string => typeof a === "string") : [])].join(" ")
          : undefined;
      const mcpMeta = tool.permissionMeta?.mcp;
      const decision = evaluateToolPermission(
        {
          toolName: call.toolName,
          readOnly: tool.readOnly,
          ...(command !== undefined ? { command } : {}),
          ...(mcpMeta ? { mcpTarget: mcpMeta } : {}),
        },
        permState,
        { sandboxed: true },
      );
      if (decision.outcome === "allow") return undefined;
      if (decision.outcome === "deny") {
        return {
          kind: "done",
          ok: false,
          output: { status: "denied" },
          error: decision.reason,
        };
      }
      if (rt.state.delegatedTask != null) {
        return {
          kind: "done",
          ok: false,
          output: { status: "denied" },
          error: `Action requires user approval in the main session: ${decision.summary}`,
        };
      }
      const kind: CodingApprovalPayload["kind"] = decision.mcpTarget ? "mcp" : command !== undefined ? "shell" : "tool";
      const payload: CodingApprovalPayload = {
        kind,
        title: kind === "shell" ? "Run this command?" : kind === "mcp" ? "Allow this MCP call?" : "Allow this action?",
        summary: decision.summary,
        reason: decision.reason,
        risk: decision.risk,
        ...(decision.command !== undefined ? { command: decision.command } : {}),
        ...(decision.mcpTarget ? { mcpTarget: decision.mcpTarget } : {}),
        ...(kind !== "shell" ? { args: call.input } : {}),
        ...(decision.proposedRule ? { proposedRule: decision.proposedRule } : {}),
      };
      return {
        kind: "suspend",
        id: `perm_${call.toolCallId}`,
        uiKind: CODING_APPROVAL_UI_KIND,
        reason: "Waiting for permission approval",
        payload: payload as unknown as JsonValue,
      };
    },
    onCallStart: (callId) => options.onCallStart?.(callId),
    onToolComplete: result => {
      const completed = options.registry.get(result.toolName);
      if (completed && !completed.readOnly) invalidateSearchProgress(rt.kernel);
      return resolveCodingProcessResult(rt, result,
        pendingCalls.find(call => call.toolCallId === result.toolCallId)?.input, options.assistantEntryId);
    },
  });

  const extensions = options.extensions ?? rt.extensions;
  const shellPreview = turnShellPreview(rt.state);
  const finalizedResults = await Promise.all(
    batch.completed.map((raw) =>
      finalizeCodingToolResult(raw, rt, extensions, options.outputLimit, shellPreview),
    ),
  );
  const completedEntries: DraftEntryInput[] = finalizedResults.flatMap(result => [toToolResultEntry(result), ...deliveredFileEntry(result)]);
  const completedIds = new Set(finalizedResults.map((r) => r.toolCallId));
  const remainingCalls = pendingCalls.filter((tc) => !completedIds.has(tc.toolCallId));
  const turnId = rt.state.activeTurnId;
  const managed = new Set(turnId ? rt.state.managedChildren?.[turnId] ?? [] : []);
  const childAgents = { ...rt.state.childAgents };
  const triageAssignment = rt.state.internalTurn?.kind === "subagent_triage" && rt.state.internalTurn.id === turnId ? true : undefined;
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
        childAgents[id] = { role: output.role, mode: output.mode, taskId, ...(triageAssignment ? { triageAssignment } : {}),
          ...(typeof output.name === "string" ? { name: output.name } : {}),
          ...(typeof output.taskBrief === "string" ? { taskBrief: output.taskBrief } : {}) };
      } else if (result.toolName === "send_input" && childAgents[id] && typeof taskId === "string") {
        childAgents[id] = { ...childAgents[id]!, taskId, triageAssignment, taskBrief: typeof output.taskBrief === "string" ? output.taskBrief : undefined };
      }
    }
  }
  const batchState = {
    ...rt.state,
    ...(rt.state.approvedOnceToolCallId && completedIds.has(rt.state.approvedOnceToolCallId) ? { approvedOnceToolCallId: null } : {}),
    ...(rt.state.shellWait && completedIds.has(rt.state.shellWait.toolCallId) ? { shellWait: undefined } : {}),
    ...(shellPreview ? { shellPreview } : {}),
    ...(turnId && managed.size ? { managedChildren: { ...rt.state.managedChildren, [turnId]: [...managed] }, childAgents } : {}),
  };

  // A multi-trap batch may also reach a waiting tool before it yields.
  // Persist the issued approvals first; the not-yet-persisted wait can safely retry.
  if (batch.suspended.length > 0 && batch.pendingTraps.length === 0) {
    const suspended = batch.suspended[0]!;
    if (suspended.background) {
      const unavailable = suspended.uiKind !== "coding.question" || rt.state.delegatedTask ||
        rt.state.subagentInbox?.taskActorId || rt.state.internalTurn || options.endAfterTool?.(suspended.toolCallId);
      const busy = batchState.backgroundInteraction || batchState.deferredQuestionAnswer;
      const error = unavailable ? "Background questions are not available for this call"
        : busy ? "A background question is already pending" : undefined;
      const question: PendingInteraction = { id: suspended.id, uiKind: suspended.uiKind,
        assistantEntryId: suspended.assistantEntryId, toolCallId: suspended.toolCallId,
        toolName: suspended.toolName, payload: suspended.payload, background: true };
      const rest = remainingCalls.filter(call => call.toolCallId !== suspended.toolCallId);
      const requestEntry: DraftEntryInput = { kind: "interaction.requested",
        data: { kind: "interaction.requested", ...question } };
      await rt.commit({
        controlState: { ...batchState, pendingToolCalls: rest, ...(!error ? { backgroundInteraction: question } : {}) },
        appendEntries: [...completedEntries,
          ...(!error ? [requestEntry] : []),
          toToolResultEntry({ toolCallId: suspended.toolCallId, toolName: suspended.toolName,
            ok: !error, output: error ? null : { status: "pending", interactionId: question.id }, ...(error ? { error } : {}) }),
        ],
      });
      return rest.length ? runCodingToolQueue(rt, options) : "done";
    }
    if (suspended.uiKind === "coding.wait_process") {
      const payload = suspended.payload as { job_id?: unknown } | null;
      const jobId = payload?.job_id;
      if (!turnId || !validJobId(jobId)) throw new Error("Invalid persisted process wait");
      const transition = turnTransition(batchState, turnId, "waiting_for_actors");
      const outcome = await rt.parkWithOutcome({
        reason: suspended.reason,
        patch: {
          controlState: { ...transition.controlState, phase: "running", pendingToolCalls: remainingCalls,
            shellWait: { turnId, toolCallId: suspended.toolCallId, jobId } },
          appendEntries: [...completedEntries, transition.entry],
        },
      });
      return outcome.status === "parked" ? "parked" : "yield";
    }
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
        const identity=childAgents[child.child_actor_id];
        return { child_actor_id: child.child_actor_id, ...result,
          ...(identity?.taskId === target.task_id ? {
            role: identity.role, mode: identity.mode,
            ...(identity.name ? { name: identity.name } : {}),
            ...(identity.taskBrief ? { taskBrief: identity.taskBrief } : {}),
          } : {}),
        };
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
    const isApproval = suspended.uiKind === CODING_APPROVAL_UI_KIND;
    const transition = turnTransition(batchState, rt.state.activeTurnId!, isApproval ? "waiting_for_approval" : "waiting_for_interaction");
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
