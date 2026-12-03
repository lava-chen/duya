import crypto from "node:crypto";
import type { ContentBlock, ModelCompleteResponse } from "@duya/ai/schema";
import type { ChannelMessage, EffectIntentRecord, JsonValue } from "@duya/protocol";
import {
  isCancelledError,
  type DraftEntryInput,
  type ExecutionStrategy,
  type RuntimeHandle,
  type ToolDefinition,
  type ToolExecResult,
} from "../extensions/types.js";
import type { CommonSystemNoteEntry } from "../protocol.js";
import {
  CONVERSATION_EVENTS,
  CONVERSATION_TRAIT_ID,
  type ConversationControlState,
  type ConversationPendingToolCall,
} from "../traits/conversation.js";
import { assembleContext } from "./context/pipeline.js";
import { ToolRegistry } from "./tools/registry.js";
import {
  createTurnId,
  parseConversationUserContent,
  validateSteerTurn,
} from "./turn.js";

export interface ReActOptions {
  /** Self-describing protocol id persisted in initialState (defaults to `duya.conversation/v1`). */
  protocol?: string;
  /** Standard traits declared by the agent (defaults to `["duya.conversation/v1"]`). */
  traits?: string[];
  modelProfile: string;
  systemPrompt: string;
  tools?: ToolDefinition[];
  maxSteps?: number;
}

function extractToolCalls(content: ContentBlock[]): ConversationPendingToolCall[] {
  const calls: ConversationPendingToolCall[] = [];
  for (const block of content) {
    if (block.type === "tool_use") {
      calls.push({
        toolCallId: block.id,
        toolName: block.name,
        input: block.input,
      });
    }
  }
  return calls;
}

function buildCancelCleanupEntries(
  pendingCalls: ConversationPendingToolCall[],
  sourceCallId: string | undefined,
  detail: unknown,
): DraftEntryInput[] {
  const entries: DraftEntryInput[] = pendingCalls.map((tc) => ({
    kind: "conversation.tool_result",
    data: {
      kind: "conversation.tool_result",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      ok: false,
      output: null,
      error: "cancelled",
    },
  }));
  const note: CommonSystemNoteEntry = {
    kind: "common.system_note",
    ...(sourceCallId ? { sourceCallId } : {}),
    reason: "cancelled",
    detail,
  };
  entries.push({ kind: "common.system_note", data: note });
  return entries;
}

const KERNEL_FATAL_CODES = new Set([
  "STALE_EPOCH",
  "LEASE_EXPIRED",
  "CHECKPOINT_CONFLICT",
  "ENTRY_CONFLICT",
  "ACTOR_TERMINATED",
  "UNAUTHORIZED",
]);

function extractErrorMeta(err: unknown): {
  code?: string;
  aiCode?: string;
  callId?: string;
  message: string;
} {
  const obj = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const code = typeof obj?.code === "string" ? obj.code : undefined;
  const callId = typeof obj?.callId === "string" ? obj.callId : undefined;
  const details =
    obj?.details && typeof obj.details === "object"
      ? (obj.details as Record<string, unknown>)
      : null;
  const aiCode = typeof details?.aiCode === "string" ? details.aiCode : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return {
    ...(code ? { code } : {}),
    ...(aiCode ? { aiCode } : {}),
    ...(callId ? { callId } : {}),
    message,
  };
}

function buildErrorCleanupEntries(
  pendingCalls: ConversationPendingToolCall[],
  meta: ReturnType<typeof extractErrorMeta>,
): DraftEntryInput[] {
  const entries: DraftEntryInput[] = pendingCalls.map((tc) => ({
    kind: "conversation.tool_result",
    data: {
      kind: "conversation.tool_result",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      ok: false,
      output: null,
      error: meta.message,
    },
  }));
  const note: CommonSystemNoteEntry = {
    kind: "common.system_note",
    ...(meta.callId ? { sourceCallId: meta.callId } : {}),
    reason: "error",
    detail: {
      message: meta.message,
      ...(meta.code ? { code: meta.code } : {}),
      ...(meta.aiCode ? { aiCode: meta.aiCode } : {}),
    },
  };
  entries.push({ kind: "common.system_note", data: note });
  return entries;
}

/**
 * Standard ReAct Execution Strategy (`@duya/harness/kits/react`).
 *
 * Implements R2 & R5 on top of `duya.conversation/v1`:
 * - Commits `conversation.assistant_turn` immediately after model completion to lock
 *   `activeAssistantEntryId` and `pendingToolCalls[]`.
 * - Keys tool invocations as `tool:${assistantEntryId}:${toolCallId}`.
 * - Runs `contextSlots`, `beforeModelCall`, and `afterToolResult` extension hooks.
 * - Supports generic multi-tool Trap pause/resume via `ToolDefinition` metadata and
 *   synthetic `conversation.tool_result` backfill on CANCEL/deny.
 */
export function createReAct<
  TControl extends ConversationControlState = ConversationControlState,
>(options: ReActOptions): ExecutionStrategy<TControl> {
  const maxSteps = options.maxSteps ?? 24;
  const baseTools = options.tools ?? [];
  const protocol = options.protocol ?? CONVERSATION_TRAIT_ID;
  const traits = options.traits ?? [CONVERSATION_TRAIT_ID];

  function buildRegistry(rt: RuntimeHandle<TControl>): ToolRegistry {
    const registry = new ToolRegistry();
    registry.registerAll(baseTools);
    registry.registerFromExtensions(rt.extensions);
    return registry;
  }

  async function applyAfterToolHooks(
    initial: ToolExecResult,
    rt: RuntimeHandle<TControl>,
  ): Promise<ToolExecResult> {
    let current = initial;
    for (const ext of rt.extensions) {
      if (ext.hooks?.afterToolResult) {
        current = await ext.hooks.afterToolResult(current, rt);
      }
    }
    return current;
  }

  async function drainAndCommitSteers(rt: RuntimeHandle<TControl>): Promise<void> {
    const steers = await rt.drainSteers();
    if (steers.length === 0) return;

    const appendEntries: DraftEntryInput[] = [];
    for (const s of steers) {
      const validation = validateSteerTurn(s.payload, rt.state.activeTurnId);
      if (!validation.valid) {
        appendEntries.push({
          kind: "common.system_note",
          data: {
            kind: "common.system_note",
            reason: "stale_steer",
            detail: {
              channelSeq: s.seq,
              expectedTurnId: validation.expectedTurnId,
              activeTurnId: rt.state.activeTurnId,
            },
          } satisfies CommonSystemNoteEntry,
        });
        continue;
      }

      appendEntries.push({
        kind: "conversation.user_msg",
        data: {
          kind: "conversation.user_msg",
          channelSeq: s.seq,
          content: parseConversationUserContent(s.payload),
          ...(rt.state.activeTurnId ? { turnId: rt.state.activeTurnId } : {}),
          isSteer: true,
          ...(validation.expectedTurnId
            ? { expectedTurnId: validation.expectedTurnId }
            : {}),
        },
      });
    }

    await rt.commitTurn({
      appendEntries,
      ackedSeqs: steers.map((s) => s.seq),
    });
  }

  async function runToolQueue(
    rt: RuntimeHandle<TControl>,
    registry: ToolRegistry,
    onCallStart: (callId: string) => void,
  ): Promise<"done" | "parked" | "yield"> {
    while (rt.state.pendingToolCalls.length > 0) {
      const tc = rt.state.pendingToolCalls[0]!;
      const assistantEntryId = rt.state.activeAssistantEntryId ?? "unknown";
      const idempotencyKey = `tool:${assistantEntryId}:${tc.toolCallId}`;
      const tool = registry.get(tc.toolName);

      if (!tool) {
        const remaining = rt.state.pendingToolCalls.slice(1);
        await rt.commitTurn({
          controlState: {
            ...rt.state,
            pendingToolCalls: remaining,
          },
          appendEntries: [
            {
              kind: "conversation.tool_result",
              data: {
                kind: "conversation.tool_result",
                toolCallId: tc.toolCallId,
                toolName: tc.toolName,
                ok: false,
                output: null,
                error: `unknown tool: ${tc.toolName}`,
              },
            },
          ],
        });
        continue;
      }

      const outcome = await tool.execute(tc.input, {
        kernel: rt.kernel,
        idempotencyKey,
        onStart: onCallStart,
      });

      if (outcome.kind === "trap_pending") {
        const parked = await rt.parkForTrap({
          controlState: {
            ...rt.state,
            phase: "awaiting_trap",
            pendingTrap: {
              trapId: outcome.trapId,
              idempotencyKey: outcome.idempotencyKey,
              assistantEntryId,
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              resource: outcome.resource,
              action: outcome.action,
              args: outcome.args,
            },
          },
        });
        return parked ? "parked" : "yield";
      }

      const toolResult =
        outcome.kind === "suspend"
          ? {
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              ok: false,
              output: null,
              error: `Tool suspension (${outcome.reason}) is not supported in ReAct loop`,
            }
          : {
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              ...(outcome.callId ? { callId: outcome.callId } : {}),
              ok: outcome.ok,
              output: outcome.output,
              ...(outcome.error ? { error: outcome.error } : {}),
            };

      const hooked = await applyAfterToolHooks(toolResult, rt);

      const remaining = rt.state.pendingToolCalls.slice(1);
      await rt.commitTurn({
        controlState: {
          ...rt.state,
          pendingToolCalls: remaining,
        },
        appendEntries: [
          {
            kind: "conversation.tool_result",
            data: {
              kind: "conversation.tool_result",
              ...(hooked.callId ? { sourceCallId: hooked.callId } : {}),
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              ok: hooked.ok,
              output: hooked.output,
              ...(hooked.error ? { error: hooked.error } : {}),
              ...(hooked.offloadedPath ? { offloadedPath: hooked.offloadedPath } : {}),
            },
          },
        ],
      });
    }
    return "done";
  }

  async function runModelLoop(
    rt: RuntimeHandle<TControl>,
    startWithPendingTools: boolean,
  ): Promise<void> {
    const registry = buildRegistry(rt);
    const toolDefs = registry.modelToolDefs();
    let activeCallId: string | undefined;

    try {
      let step = 0;
      let runToolsFirst = startWithPendingTools && rt.state.pendingToolCalls.length > 0;

      while (step < maxSteps) {
        if (runToolsFirst) {
          runToolsFirst = false;
          const queueStatus = await runToolQueue(rt, registry, (id) => {
            activeCallId = id;
          });
          if (queueStatus !== "done") return;
          await drainAndCommitSteers(rt);
        }

        step++;
        let modelReq = await assembleContext({
          baseSystemPrompt: options.systemPrompt,
          state: rt.state,
          entries: rt.entries,
          baseEntryId: rt.baseEntryId,
          mounts: rt.mounts,
          extensions: rt.extensions,
          tools: toolDefs,
        });
        for (const ext of rt.extensions) {
          if (ext.hooks?.beforeModelCall) {
            modelReq = await ext.hooks.beforeModelCall(modelReq, rt);
          }
        }

        const modelIdempotencyKey = `model:${rt.headEntryId ?? "root"}:${rt.state.turnCount}`;
        const modelReply = await rt.kernel.invoke(
          `/models/${rt.state.modelProfile}`,
          "complete",
          modelReq as unknown as JsonValue,
          {
            idempotencyKey: modelIdempotencyKey,
            stream: true,
            onStart: (id) => {
              activeCallId = id;
            },
          },
        );

        const response = modelReply.output as unknown as ModelCompleteResponse;
        const toolCalls = extractToolCalls(response.content);
        const assistantEntryId = `e_${crypto.randomUUID()}`;
        const turnId = rt.state.activeTurnId;

        // R2: Atomically commit assistant turn, assistantEntryId, and pendingToolCalls in one transaction.
        await rt.commitTurn({
          controlState: {
            ...rt.state,
            phase: toolCalls.length > 0 ? "running" : "idle",
            turnCount: rt.state.turnCount + 1,
            activeTurnId: toolCalls.length > 0 ? turnId : null,
            activeAssistantEntryId: toolCalls.length > 0 ? assistantEntryId : null,
            pendingToolCalls: toolCalls,
            pendingTrap: null,
          },
          appendEntries: [
            {
              entryId: assistantEntryId,
              kind: "conversation.assistant_turn",
              data: {
                kind: "conversation.assistant_turn",
                sourceCallId: modelReply.call_id,
                modelProfile: rt.state.modelProfile,
                ...(turnId ? { turnId } : {}),
                content: response.content,
                stopReason: response.stopReason,
                usage: response.usage,
              },
            },
          ],
          events: [
            {
              event_type: CONVERSATION_EVENTS.ASSISTANT_TURN_COMMITTED,
              payload: {
                source_call_id: modelReply.call_id,
                stop_reason: response.stopReason,
                turn_id: turnId,
              },
            },
          ],
        });

        if (toolCalls.length === 0) {
          return;
        }

        const queueStatus = await runToolQueue(rt, registry, (id) => {
          activeCallId = id;
        });
        if (queueStatus !== "done") return;

        await drainAndCommitSteers(rt);
      }

      // Max steps reached: cleanly return to idle.
      await rt.commitTurn({
        controlState: {
          ...rt.state,
          phase: "idle",
          activeTurnId: null,
          activeAssistantEntryId: null,
          pendingToolCalls: [],
          pendingTrap: null,
        },
      });
    } catch (err) {
      if (isCancelledError(err)) {
        rt.kernel.resetAbortSignal();
        const cleanupEntries = buildCancelCleanupEntries(
          rt.state.pendingToolCalls,
          err.callId ?? activeCallId,
          { message: err.message },
        );
        await rt.commitTurn({
          controlState: {
            ...rt.state,
            phase: "idle",
            activeTurnId: null,
            activeAssistantEntryId: null,
            pendingToolCalls: [],
            pendingTrap: null,
          },
          appendEntries: cleanupEntries,
          events: [
            {
              event_type: CONVERSATION_EVENTS.TURN_CANCELLED,
              payload: { source_call_id: err.callId ?? activeCallId ?? null },
            },
          ],
        });
        return;
      }

      const meta = extractErrorMeta(err);
      if (meta.code && KERNEL_FATAL_CODES.has(meta.code)) {
        throw err;
      }

      const sourceCallId = meta.callId ?? activeCallId;
      await rt.commitTurn({
        controlState: {
          ...rt.state,
          phase: "idle",
          activeTurnId: null,
          activeAssistantEntryId: null,
          pendingToolCalls: [],
          pendingTrap: null,
        },
        appendEntries: buildErrorCleanupEntries(rt.state.pendingToolCalls, {
          ...meta,
          ...(sourceCallId ? { callId: sourceCallId } : {}),
        }),
        events: [
          {
            event_type: CONVERSATION_EVENTS.TURN_FAILED,
            payload: {
              source_call_id: sourceCallId ?? null,
              message: meta.message,
              ...(meta.code ? { code: meta.code } : {}),
              ...(meta.aiCode ? { ai_code: meta.aiCode } : {}),
            },
          },
        ],
      });
    }
  }

  return {
    initialState(): TControl {
      const base: ConversationControlState = {
        protocol,
        traits,
        schemaVersion: 1,
        modelProfile: options.modelProfile,
        phase: "idle",
        turnCount: 0,
        activeTurnId: null,
        activeAssistantEntryId: null,
        pendingToolCalls: [],
        pendingTrap: null,
      };
      return base as TControl;
    },

    async onUnresolvedEffects(
      effects: EffectIntentRecord[],
      rt: RuntimeHandle<TControl>,
    ): Promise<void> {
      const notes: DraftEntryInput[] = [];
      for (const eff of effects) {
        await rt.kernel.resolveEffect({
          idempotencyKey: eff.idempotency_key,
          resolution: "NOT_EXECUTED",
          evidence: { reason: "harness_restart_reconcile" },
        });
        notes.push({
          kind: "common.system_note",
          data: {
            kind: "common.system_note",
            reason: "unknown_effect",
            detail: {
              idempotencyKey: eff.idempotency_key,
              resource: eff.resource,
              action: eff.action,
            },
          } satisfies CommonSystemNoteEntry,
        });
      }
      if (notes.length > 0) {
        await rt.commitTurn({ appendEntries: notes });
      }
    },

    async onResume(rt: RuntimeHandle<TControl>): Promise<void> {
      if (rt.state.phase === "running" && !rt.state.pendingTrap) {
        await runModelLoop(rt, rt.state.pendingToolCalls.length > 0);
      }
    },

    async onMessage(
      msg: ChannelMessage,
      rt: RuntimeHandle<TControl>,
    ): Promise<void> {
      const payload = (msg.payload ?? {}) as Record<string, unknown>;

      // Control wakeup after `traps.resolve`.
      if (msg.priority === "control" && payload.kind === "trap_resolved") {
        const pt = rt.state.pendingTrap;
        if (!pt || (typeof payload.trap_id === "string" && payload.trap_id !== pt.trapId)) {
          // Stale or already-consumed trap resolution: ack without turning it into a user message.
          await rt.commitTurn({ ackedSeqs: [msg.seq] });
          return;
        }
        const registry = buildRegistry(rt);
        const tool = registry.get(pt.toolName);
        let activeCallId: string | undefined;
        try {
          if (payload.decision === "approve") {
            const res = await rt.kernel.invoke(pt.resource, pt.action, pt.args as JsonValue, {
              idempotencyKey: pt.idempotencyKey,
              stream: Boolean(tool?.streamOnTrapResume),
              onStart: (id) => {
                activeCallId = id;
              },
            });
            const normalized = tool?.normalizeTrapResult
              ? tool.normalizeTrapResult(res)
              : { ok: true, output: res.output };
            const hooked = await applyAfterToolHooks(
              {
                toolCallId: pt.toolCallId,
                toolName: pt.toolName,
                callId: res.call_id,
                ok: normalized.ok,
                output: normalized.output,
                ...(normalized.error ? { error: normalized.error } : {}),
              },
              rt,
            );
            const remaining = rt.state.pendingToolCalls.filter(
              (tc) => tc.toolCallId !== pt.toolCallId,
            );
            await rt.commitTurn({
              controlState: {
                ...rt.state,
                phase: "running",
                pendingTrap: null,
                pendingToolCalls: remaining,
              },
              appendEntries: [
                {
                  kind: "conversation.tool_result",
                  data: {
                    kind: "conversation.tool_result",
                    ...(hooked.callId ? { sourceCallId: hooked.callId } : {}),
                    toolCallId: pt.toolCallId,
                    toolName: pt.toolName,
                    ok: hooked.ok,
                    output: hooked.output,
                    ...(hooked.error ? { error: hooked.error } : {}),
                    ...(hooked.offloadedPath ? { offloadedPath: hooked.offloadedPath } : {}),
                  },
                },
              ],
              ackedSeqs: [msg.seq],
            });
          } else {
            const remaining = rt.state.pendingToolCalls.filter(
              (tc) => tc.toolCallId !== pt.toolCallId,
            );
            await rt.commitTurn({
              controlState: {
                ...rt.state,
                phase: "running",
                pendingTrap: null,
                pendingToolCalls: remaining,
              },
              appendEntries: [
                {
                  kind: "conversation.tool_result",
                  data: {
                    kind: "conversation.tool_result",
                    toolCallId: pt.toolCallId,
                    toolName: pt.toolName,
                    ok: false,
                    output: null,
                    error: "denied by user",
                  },
                },
                {
                  kind: "common.system_note",
                  data: {
                    kind: "common.system_note",
                    reason: "trap_denied",
                    detail: { trapId: pt.trapId, toolName: pt.toolName },
                  } satisfies CommonSystemNoteEntry,
                },
              ],
              ackedSeqs: [msg.seq],
            });
          }
        } catch (err) {
          if (isCancelledError(err)) {
            rt.kernel.resetAbortSignal();
            await rt.commitTurn({
              controlState: {
                ...rt.state,
                phase: "idle",
                activeTurnId: null,
                activeAssistantEntryId: null,
                pendingToolCalls: [],
                pendingTrap: null,
              },
              appendEntries: buildCancelCleanupEntries(
                rt.state.pendingToolCalls,
                err.callId ?? activeCallId,
                { message: err.message },
              ),
              events: [
                {
                  event_type: CONVERSATION_EVENTS.TURN_CANCELLED,
                  payload: { source_call_id: err.callId ?? activeCallId ?? null },
                },
              ],
              ackedSeqs: [msg.seq],
            });
            return;
          }
          const callId =
            err &&
            typeof err === "object" &&
            typeof (err as { callId?: unknown }).callId === "string"
              ? (err as { callId: string }).callId
              : activeCallId;
          const remaining = rt.state.pendingToolCalls.filter(
            (tc) => tc.toolCallId !== pt.toolCallId,
          );
          await rt.commitTurn({
            controlState: {
              ...rt.state,
              phase: "running",
              pendingTrap: null,
              pendingToolCalls: remaining,
            },
            appendEntries: [
              {
                kind: "conversation.tool_result",
                data: {
                  kind: "conversation.tool_result",
                  ...(callId ? { sourceCallId: callId } : {}),
                  toolCallId: pt.toolCallId,
                  toolName: pt.toolName,
                  ok: false,
                  output: null,
                  error: err instanceof Error ? err.message : String(err),
                },
              },
            ],
            ackedSeqs: [msg.seq],
          });
        }

        await runModelLoop(rt, true);
        return;
      }

      if (msg.priority === "control") {
        await rt.commitTurn({ ackedSeqs: [msg.seq] });
        return;
      }

      // Normal or steer user message.
      if (msg.priority === "steer") {
        const validation = validateSteerTurn(msg.payload, rt.state.activeTurnId);
        if (!validation.valid) {
          await rt.commitTurn({
            appendEntries: [
              {
                kind: "common.system_note",
                data: {
                  kind: "common.system_note",
                  reason: "stale_steer",
                  detail: {
                    channelSeq: msg.seq,
                    expectedTurnId: validation.expectedTurnId,
                    activeTurnId: rt.state.activeTurnId,
                  },
                } satisfies CommonSystemNoteEntry,
              },
            ],
            ackedSeqs: [msg.seq],
          });
          return;
        }
      }

      const turnId = rt.state.activeTurnId ?? createTurnId();
      const content = parseConversationUserContent(msg.payload);
      const expectedTurnId =
        typeof payload.expectedTurnId === "string" && payload.expectedTurnId
          ? payload.expectedTurnId
          : undefined;

      await rt.commitTurn({
        controlState: {
          ...rt.state,
          phase: "running",
          activeTurnId: turnId,
        },
        appendEntries: [
          {
            kind: "conversation.user_msg",
            data: {
              kind: "conversation.user_msg",
              channelSeq: msg.seq,
              content,
              turnId,
              ...(msg.priority === "steer" ? { isSteer: true } : {}),
              ...(expectedTurnId ? { expectedTurnId } : {}),
            },
          },
        ],
        ackedSeqs: [msg.seq],
      });

      await runModelLoop(rt, false);
    },
  };
}
