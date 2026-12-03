import crypto from "node:crypto";
import type { ContentBlock } from "@duya/ai/schema";
import {
  buildPreResolvedEffectsMap,
  invokeModel,
  isCancelledError,
  isInteractionResponsePayload,
  type ActorLifecycle,
  type DraftEntryInput,
  type HarnessExtension,
  type PreResolvedToolEffect,
  type RuntimeHandle,
  type ToolDefinition,
} from "@duya/harness";
import {
  createTurnId,
  parseConversationUserContent,
  ToolRegistry,
  validateSteerTurn,
} from "@duya/harness/kits";
import { CONVERSATION_EVENTS } from "@duya/harness/protocol";
import type { ChannelMessage, EffectIntentRecord, JsonValue } from "@duya/protocol";
import { estimateTextTokens } from "../context/budget.js";
import {
  applyObservationMask,
  planCodingCompaction,
  resolveCompactionPolicy,
  runCodingCompaction,
  runEpochCompaction,
  type CodingCompactionPolicy,
  type ViewProjectionOptions,
} from "../context/compaction.js";
import {
  buildCancelCleanupEntries,
  buildStaleSteerNote,
  buildTrapDeniedNote,
  buildUnresolvedEffectNote,
} from "../context/notices.js";
import { buildCodingModelRequest } from "../context/prompt-builder.js";
import {
  buildCodingRuntimeNotices,
  detectDuyaSurface,
  renderCodingSystemPromptLayers,
  type CodingPromptEnvironment,
  type CodingPromptOptions,
  type CodingSystemPromptLayers,
} from "../prompt/index.js";
import {
  CODING_PROTOCOL_ID,
  CODING_TRAITS,
  type CodingControlState,
  type CodingPendingToolCall,
  type CodingPendingTrapRef,
} from "../../protocol.js";
import { createCodingTools, type OutputLimitOptions } from "../tools/index.js";
import { resolveOutputLimit } from "../tools/output-limit.js";
import {
  finalizeCodingToolResult,
  runCodingToolQueue,
  toToolResultEntry,
} from "./scheduler.js";

/**
 * Produces ready-to-append dynamic tail blocks for one model call.
 * Returned blocks are appended after conversation history; they must not be
 * persisted or folded into the system prefix. Use `formatRuntimeNotice` to wrap
 * `<system-reminder>` content so custom providers do not forget the tag.
 */
export type CodingRuntimeNoticeProvider = (
  rt: RuntimeHandle<CodingControlState>,
) => Promise<string[]> | string[];

export interface CodingActorOptions {
  modelProfile?: string;
  /**
   * Full replacement for the rendered system prompt.
   * When set, `prompt` is ignored.
   */
  systemPrompt?: string;
  /** Static prompt customizations used when `systemPrompt` is not set. */
  prompt?: CodingPromptOptions;
  /**
   * Dynamic tail provider evaluated before every model call.
   * Defaults to date metadata; set `false` to disable.
   * Provider failures are swallowed so they cannot abort the coding loop.
   */
  runtimeNotices?: false | CodingRuntimeNoticeProvider;
  /** Replace the built-in toolset when supplying a custom lifecycle. */
  tools?: ToolDefinition[];
  defaultCwd?: string;
  /** Include read-only workspace discovery tools. Default true. */
  includeSearchTools?: boolean;
  maxSteps?: number;
  compaction?: CodingCompactionPolicy;
  outputLimit?: OutputLimitOptions;
  trapBarrierMode?: "all" | "any";
  collectMultipleTraps?: boolean;
}

function resolvePromptEnvironment(options: CodingActorOptions): CodingPromptEnvironment {
  return {
    surface: options.prompt?.environment?.surface ?? detectDuyaSurface(),
    workspaceRoot:
      options.prompt?.environment?.workspaceRoot ?? options.defaultCwd ?? "/workspace",
    shell: options.prompt?.environment?.shell ?? "bash",
    platform: options.prompt?.environment?.platform ?? process.platform,
    ...(options.prompt?.environment?.gitBranch
      ? { gitBranch: options.prompt.environment.gitBranch }
      : {}),
  };
}

async function resolveRuntimeNotices(
  rt: RuntimeHandle<CodingControlState>,
  provider: false | CodingRuntimeNoticeProvider,
): Promise<string[]> {
  if (provider === false) return [];
  try {
    return await provider(rt);
  } catch {
    // Runtime notices are best-effort; a provider failure must not abort the loop.
    return [];
  }
}

function extractToolCalls(content: ContentBlock[]): CodingPendingToolCall[] {
  const calls: CodingPendingToolCall[] = [];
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

function activePendingTraps(state: CodingControlState): CodingPendingTrapRef[] {
  if (state.pendingTraps && state.pendingTraps.length > 0) {
    return state.pendingTraps;
  }
  return state.pendingTrap ? [state.pendingTrap] : [];
}

function buildToolRegistry(
  baseTools: ReadonlyArray<ToolDefinition>,
  extensions: ReadonlyArray<HarnessExtension<CodingControlState>>,
): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerAll(baseTools);
  registry.registerFromExtensions(extensions);
  registry.freezeStaticPrefix();

  // Wire deferred tool activation (e.g. MCP tool_search) to append-only tail updates.
  for (const ext of extensions) {
    const maybeDeferred = ext as HarnessExtension<CodingControlState> & {
      setOnActivateTools?: (cb: (tools: ReadonlyArray<ToolDefinition>) => void) => void;
    };
    if (typeof maybeDeferred.setOnActivateTools === "function") {
      maybeDeferred.setOnActivateTools((tools) => {
        registry.activateDeferred(tools);
      });
    }
  }

  return registry;
}

/**
 * Sovereign Coding Agent lifecycle implementation built purely on
 * `@duya/harness/runtime` + atomic `@duya/harness/kits/{model,tools,turn}` primitives.
 *
 * Zero dependency on `createReAct`: owns its loop, lazy DAG reads, prompt cache
 * boundaries, compaction anchor, parallel read-only tool scheduling, multi-trap
 * barrier + zombie trap revocation, and crash-recovery effect reuse.
 */
export function createCodingActor(
  options: CodingActorOptions = {},
): ActorLifecycle<CodingControlState> {
  const maxSteps = options.maxSteps ?? 24;
  const modelProfile = options.modelProfile ?? "default";
  const promptEnv = resolvePromptEnvironment(options);
  const promptLayers: CodingSystemPromptLayers =
    options.systemPrompt !== undefined
      ? { staticPrefix: options.systemPrompt, projectRules: "" }
      : renderCodingSystemPromptLayers(promptEnv, options.prompt);
  const runtimeNotices: false | CodingRuntimeNoticeProvider =
    options.runtimeNotices ??
    (() =>
      buildCodingRuntimeNotices({
        now: new Date(),
        cwd: promptEnv.workspaceRoot,
        os: promptEnv.platform,
        shell: promptEnv.shell,
        gitBranch: promptEnv.gitBranch,
      }));
  const baseTools = options.tools ?? createCodingTools({
    defaultCwd: options.defaultCwd ?? "/workspace",
    includeSearchTools: options.includeSearchTools,
  });
  const trapBarrierMode = options.trapBarrierMode ?? "all";
  let preResolvedEffects = new Map<string, PreResolvedToolEffect>();

  async function drainAndCommitSteers(rt: RuntimeHandle<CodingControlState>): Promise<void> {
    const steers = await rt.drainInbox((msg) => msg.priority === "steer");
    if (steers.length === 0) return;

    const appendEntries: DraftEntryInput[] = [];
    for (const s of steers) {
      const validation = validateSteerTurn(s.payload, rt.state.activeTurnId);
      if (!validation.valid) {
        appendEntries.push(
          buildStaleSteerNote({
            channelSeq: s.seq,
            expectedTurnId: validation.expectedTurnId,
            activeTurnId: rt.state.activeTurnId,
          }),
        );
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

    await rt.commit({
      appendEntries,
      ackedSeqs: steers.map((s) => s.seq),
    });
  }

  async function runCodingLoop(
    rt: RuntimeHandle<CodingControlState>,
    startWithPendingTools: boolean,
  ): Promise<void> {
    const registry = buildToolRegistry(baseTools, rt.extensions);
    const initialToolDefs = registry.modelToolDefs();
    const readOnlyTools = new Set(
      registry.list().filter((t) => t.readOnly).map((t) => t.definition.name),
    );
    const artifactDir = resolveOutputLimit(options.outputLimit).artifactDir;
    const fixedTokens =
      estimateTextTokens(promptLayers.staticPrefix) +
      estimateTextTokens(promptLayers.projectRules) +
      estimateTextTokens(JSON.stringify(initialToolDefs));
    const projectionOptions: ViewProjectionOptions = {
      minMaskTokens: resolveCompactionPolicy(options.compaction).minMaskTokens,
      readOnlyTools,
      artifactDir,
      actorId: rt.actorId,
    };
    let activeCallId: string | undefined;

    try {
      let step = 0;
      let runToolsFirst = startWithPendingTools && rt.state.pendingToolCalls.length > 0;

      while (step < maxSteps) {
        if (runToolsFirst) {
          runToolsFirst = false;
          const queueStatus = await runCodingToolQueue(rt, {
            assistantEntryId: rt.state.activeAssistantEntryId ?? "unknown",
            registry,
            extensions: rt.extensions,
            preResolvedEffects,
            outputLimit: options.outputLimit,
            collectMultipleTraps: options.collectMultipleTraps,
            trapBarrierMode,
            onCallStart: (id) => {
              activeCallId = id;
            },
          });
          if (queueStatus !== "done") return;
          await drainAndCommitSteers(rt);
        }

        step++;

        // Lazy O(window) DAG read anchored at Coding Agent's own compactionAnchorId.
        let activeEntries = await rt.readEntries({
          stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null,
        });

        const decision = planCodingCompaction({
          entries: activeEntries,
          state: rt.state,
          nowMs: Date.now(),
          fixedTokens,
          policy: options.compaction,
          projection: projectionOptions,
        });

        if (decision.action === "mask") {
          await applyObservationMask(rt, activeEntries, decision.maskBeforeEntryId, {
            projection: projectionOptions,
            artifactDir,
          });
        } else if (decision.action === "fold") {
          await runEpochCompaction(rt, activeEntries, {
            cutIndex: decision.cutIndex,
            policy: options.compaction,
            projection: projectionOptions,
            reason: "auto",
          });
          activeEntries = await rt.readEntries({
            stopAtEntryId: rt.state.compactionAnchorId ?? null,
          });
        }

        const toolDefs = registry.modelToolDefs();
        for (const t of registry.list()) {
          if (t.readOnly) readOnlyTools.add(t.definition.name);
        }
        const modelReq = await buildCodingModelRequest({
          baseSystemPrompt: promptLayers.staticPrefix,
          projectRulesPrompt: promptLayers.projectRules,
          rt,
          entries: activeEntries,
          tools: toolDefs,
          staticToolPrefixEndIndex: registry.staticPrefixEndIndex(),
          extensions: rt.extensions,
          extraDynamicNotices: await resolveRuntimeNotices(rt, runtimeNotices),
          projection: {
            ...projectionOptions,
            maskBeforeEntryId: rt.state.observationMaskBeforeEntryId ?? null,
          },
        });

        const modelIdempotencyKey = `model:${rt.headEntryId ?? "root"}:${rt.state.turnCount}`;
        const { callId, response } = await invokeModel(rt, rt.state.modelProfile, {
          ...modelReq,
          ...(rt.state.reasoningEffort ? { reasoningEffort: rt.state.reasoningEffort } : {}),
        }, {
          idempotencyKey: modelIdempotencyKey,
          stream: true,
          onStart: (id) => {
            activeCallId = id;
          },
        });

        const toolCalls = extractToolCalls(response.content);
        const assistantEntryId = `e_${crypto.randomUUID()}`;
        const turnId = rt.state.activeTurnId;

        await rt.commit({
          controlState: {
            ...rt.state,
            phase: toolCalls.length > 0 ? "running" : "idle",
            turnCount: rt.state.turnCount + 1,
            activeTurnId: toolCalls.length > 0 ? turnId : null,
            activeAssistantEntryId: toolCalls.length > 0 ? assistantEntryId : null,
            pendingToolCalls: toolCalls,
            pendingTrap: null,
            pendingTraps: [],
            lastModelCallAtMs: Date.now(),
          },
          appendEntries: [
            {
              entryId: assistantEntryId,
              kind: "conversation.assistant_turn",
              data: {
                kind: "conversation.assistant_turn",
                sourceCallId: callId,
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
                source_call_id: callId,
                stop_reason: response.stopReason,
                turn_id: turnId,
              },
            },
          ],
        });

        if (toolCalls.length === 0) {
          return;
        }

        const queueStatus = await runCodingToolQueue(rt, {
          assistantEntryId,
          registry,
          extensions: rt.extensions,
          preResolvedEffects,
          outputLimit: options.outputLimit,
          collectMultipleTraps: options.collectMultipleTraps,
          trapBarrierMode,
          onCallStart: (id) => {
            activeCallId = id;
          },
        });
        if (queueStatus !== "done") return;

        await drainAndCommitSteers(rt);
      }

      // Max steps reached: cleanly return to idle.
      await rt.commit({
        controlState: {
          ...rt.state,
          phase: "idle",
          activeTurnId: null,
          activeAssistantEntryId: null,
          pendingToolCalls: [],
          pendingTrap: null,
          pendingTraps: [],
          pendingInteraction: null,
        },
      });
    } catch (err) {
      if (isCancelledError(err)) {
        rt.kernel.resetAbortSignal();
        const zombieTrapIds = activePendingTraps(rt.state).map((t) => t.trapId);
        if (zombieTrapIds.length > 0) {
          await rt.cancelTraps(zombieTrapIds);
        }
        const cleanupEntries = buildCancelCleanupEntries(
          rt.state.pendingToolCalls,
          err.callId ?? activeCallId,
          { message: err.message },
        );
        await rt.commit({
          controlState: {
            ...rt.state,
            phase: "idle",
            activeTurnId: null,
            activeAssistantEntryId: null,
            pendingToolCalls: [],
            pendingTrap: null,
            pendingTraps: [],
            pendingInteraction: null,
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
      throw err;
    }
  }

  return {
    initialState(): CodingControlState {
      return {
        protocol: CODING_PROTOCOL_ID,
        traits: [...CODING_TRAITS],
        schemaVersion: 1,
        modelProfile,
        phase: "idle",
        turnCount: 0,
        activeTurnId: null,
        activeAssistantEntryId: null,
        pendingToolCalls: [],
        pendingTrap: null,
        pendingTraps: [],
        trapBarrierMode,
        pendingInteraction: null,
        compactionAnchorId: null,
        observationMaskBeforeEntryId: null,
        compactionEpoch: 0,
        lastModelCallAtMs: null,
        lastViewRewriteEntryId: null,
      };
    },

    async onUnresolvedEffects(
      effects: EffectIntentRecord[],
      rt: RuntimeHandle<CodingControlState>,
    ): Promise<void> {
      // Preserve already-settled/failed effects so executeToolBatch skips replaying write tools.
      preResolvedEffects = buildPreResolvedEffectsMap(effects);

      const notes: DraftEntryInput[] = [];
      for (const eff of effects) {
        if (eff.status === "SETTLED" || eff.status === "FAILED") {
          continue;
        }
        await rt.kernel.resolveEffect({
          idempotencyKey: eff.idempotency_key,
          resolution: "NOT_EXECUTED",
          evidence: { reason: "coding_agent_restart_reconcile" },
        });
        notes.push(
          buildUnresolvedEffectNote({
            idempotencyKey: eff.idempotency_key,
            resource: eff.resource,
            action: eff.action,
            resolution: "NOT_EXECUTED",
          }),
        );
      }
      if (notes.length > 0) {
        await rt.commit({ appendEntries: notes });
      }
    },

    async onResume(rt: RuntimeHandle<CodingControlState>): Promise<void> {
      const traps = activePendingTraps(rt.state);
      if (
        rt.state.phase === "running" &&
        traps.length === 0 &&
        !rt.state.pendingInteraction
      ) {
        await runCodingLoop(rt, rt.state.pendingToolCalls.length > 0);
      }
    },

    async onMessage(
      msg: ChannelMessage,
      rt: RuntimeHandle<CodingControlState>,
    ): Promise<void> {
      const payload = (msg.payload ?? {}) as Record<string, unknown>;
      const traps = activePendingTraps(rt.state);
      const pendingInteraction = rt.state.pendingInteraction ?? null;

      // Resume suspended tool interaction when client sends `interaction_response`.
      if (pendingInteraction && isInteractionResponsePayload(payload)) {
        if (payload.id !== pendingInteraction.id) {
          await rt.commit({
            appendEntries: [
              {
                kind: "common.system_note",
                data: {
                  kind: "common.system_note",
                  reason: "stale_steer",
                  detail: {
                    reason: "mismatched_interaction_id",
                    expectedInteractionId: pendingInteraction.id,
                    receivedInteractionId: payload.id,
                    channelSeq: msg.seq,
                  },
                },
              },
            ],
            ackedSeqs: [msg.seq],
          });
          return;
        }

        const remainingCalls = rt.state.pendingToolCalls.filter(
          (tc) => tc.toolCallId !== pendingInteraction.toolCallId,
        );
        const toolResultEntry: DraftEntryInput = {
          kind: "conversation.tool_result",
          data: {
            kind: "conversation.tool_result",
            toolCallId: pendingInteraction.toolCallId,
            toolName: pendingInteraction.toolName,
            ok: !payload.cancelled,
            output: payload.value,
            ...(payload.cancelled ? { error: "cancelled by user" } : {}),
          },
        };

        await rt.commit({
          controlState: {
            ...rt.state,
            phase: "running",
            pendingToolCalls: remainingCalls,
            pendingInteraction: null,
          },
          appendEntries: [toolResultEntry],
          ackedSeqs: [msg.seq],
        });

        await runCodingLoop(rt, remainingCalls.length > 0);
        return;
      }

      if (msg.priority === "control" && payload.kind === "trap_resolved") {
        const target = traps.find((trap) => trap.trapId === payload.trap_id);
        const decision = payload.decision;
        if (!target || (decision !== "approve" && decision !== "deny")) {
          // An in-flight tool can consume its approval before this wakeup arrives.
          await rt.commit({ ackedSeqs: [msg.seq] });
          return;
        }
        const remainingTraps = traps.filter((t) => t.trapId !== target.trapId);
        const remainingCalls = rt.state.pendingToolCalls.filter(
          (tc) => tc.toolCallId !== target.toolCallId,
        );
        const registry = buildToolRegistry(baseTools, rt.extensions);
        const tool = registry.get(target.toolName);
        let activeCallId: string | undefined;

        const appendEntries: DraftEntryInput[] = [];
        try {
          if (decision === "approve") {
            const res = await rt.kernel.invoke(target.resource, target.action, target.args as JsonValue, {
              idempotencyKey: target.idempotencyKey,
              stream: Boolean(tool?.streamOnTrapResume),
              onStart: (id) => {
                activeCallId = id;
              },
            });
            const normalized = tool?.normalizeTrapResult
              ? tool.normalizeTrapResult(res)
              : { ok: true, output: res.output };
            const finalized = await finalizeCodingToolResult(
              {
                toolCallId: target.toolCallId,
                toolName: target.toolName,
                callId: res.call_id,
                ok: normalized.ok,
                output: normalized.output,
                ...(normalized.error ? { error: normalized.error } : {}),
              },
              rt,
              rt.extensions,
              options.outputLimit,
            );
            appendEntries.push(toToolResultEntry(finalized));
          } else {
            appendEntries.push({
              kind: "conversation.tool_result",
              data: {
                kind: "conversation.tool_result",
                toolCallId: target.toolCallId,
                toolName: target.toolName,
                ok: false,
                output: null,
                error: "denied by user",
              },
            });
            appendEntries.push(buildTrapDeniedNote(target.trapId, target.toolName));
          }
        } catch (err) {
          if (isCancelledError(err)) {
            rt.kernel.resetAbortSignal();
            if (remainingTraps.length > 0) {
              await rt.cancelTraps(remainingTraps.map((t) => t.trapId));
            }
            await rt.commit({
              controlState: {
                ...rt.state,
                phase: "idle",
                activeTurnId: null,
                activeAssistantEntryId: null,
                pendingToolCalls: [],
                pendingTrap: null,
                pendingTraps: [],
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
          appendEntries.push({
            kind: "conversation.tool_result",
            data: {
              kind: "conversation.tool_result",
              ...(callId ? { sourceCallId: callId } : {}),
              toolCallId: target.toolCallId,
              toolName: target.toolName,
              ok: false,
              output: null,
              error: err instanceof Error ? err.message : String(err),
            },
          });
        }

        const barrierMode = rt.state.trapBarrierMode ?? trapBarrierMode;
        if (remainingTraps.length > 0 && barrierMode === "all") {
          await rt.parkForTraps(remainingTraps, {
            mode: "all",
            patch: {
              controlState: {
                ...rt.state,
                phase: "awaiting_trap",
                pendingToolCalls: remainingCalls,
                pendingTrap: remainingTraps[0]!,
                pendingTraps: remainingTraps,
              },
              appendEntries,
              ackedSeqs: [msg.seq],
            },
          });
          return;
        }

        await rt.commit({
          controlState: {
            ...rt.state,
            phase: "running",
            pendingToolCalls: remainingCalls,
            pendingTrap: remainingTraps[0] ?? null,
            pendingTraps: remainingTraps,
          },
          appendEntries,
          ackedSeqs: [msg.seq],
        });

        await runCodingLoop(rt, remainingCalls.length > 0);
        return;
      }

      if (msg.priority === "control") {
        await rt.commit({ ackedSeqs: [msg.seq] });
        return;
      }

      // Preemption: if a new user message or steer arrives while awaiting traps or user input, clean up first.
      const wasPreempted = traps.length > 0 || pendingInteraction !== null;
      const preemptionCleanup: DraftEntryInput[] = [];
      if (traps.length > 0) {
        await rt.cancelTraps(traps.map((t) => t.trapId));
      }
      if (wasPreempted) {
        preemptionCleanup.push(
          ...buildCancelCleanupEntries(rt.state.pendingToolCalls, undefined, {
            reason: "preempted_by_user_message",
            channelSeq: msg.seq,
          }),
        );
      }

      // Steer validation when no preemption occurred.
      if (msg.priority === "steer" && !wasPreempted) {
        const validation = validateSteerTurn(msg.payload, rt.state.activeTurnId);
        if (!validation.valid) {
          await rt.commit({
            appendEntries: [
              buildStaleSteerNote({
                channelSeq: msg.seq,
                expectedTurnId: validation.expectedTurnId,
                activeTurnId: rt.state.activeTurnId,
              }),
            ],
            ackedSeqs: [msg.seq],
          });
          return;
        }
      }

      // Explicit manual compaction command (`/compact` payload).
      if (payload.kind === "compact") {
        const activeEntries = await rt.readEntries({
          stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null,
        });
        await runCodingCompaction(rt, activeEntries, { policy: options.compaction });
        await rt.commit({ ackedSeqs: [msg.seq] });
        return;
      }

      const turnId = wasPreempted ? createTurnId() : (rt.state.activeTurnId ?? createTurnId());
      const content = parseConversationUserContent(msg.payload);
      const expectedTurnId =
        typeof payload.expectedTurnId === "string" && payload.expectedTurnId
          ? payload.expectedTurnId
          : undefined;

      await rt.commit({
        controlState: {
          ...rt.state,
          phase: "running",
          activeTurnId: turnId,
          ...(wasPreempted
            ? {
                activeAssistantEntryId: null,
                pendingToolCalls: [],
                pendingTrap: null,
                pendingTraps: [],
                pendingInteraction: null,
              }
            : {}),
        },
        appendEntries: [
          ...preemptionCleanup,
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

      await runCodingLoop(rt, false);
    },
  };
}
