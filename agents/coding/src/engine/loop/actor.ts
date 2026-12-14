import type { ModelCompleteRequest } from "@duya/ai/schema";
import { admitMentions, appendMentionContext, type CodingMentionResolver } from "../mentions/index.js";
import { buildChildReport, childReportEntry, delegatedTask as isLegacyDelegation, readReceipt, subagentInboxEntry, terminalResult, waitResult } from "./subagent-inbox.js";
import { processInboxEntry, resolveCodingProcessResult } from "./process-inbox.js";
import { recoverEffect } from "@duya-ai/harness-sdk";
import { createMemoryAdapter, type DiscoveredMemoryBinding } from "@duya-ai/harness-sdk/memory";
import crypto from "node:crypto";
import { estimateMessagesTokens, estimateRequestTokens } from "@duya/ai/catalog";
import type { ContentBlock } from "@duya/ai/schema";
import {
  buildPreResolvedEffectsMap,
  invokeModel,
  isCancelledError,
  isInteractionResponsePayload,
  type ActorLifecycle,
  type CommitPatch,
  type DraftEntryInput,
  type HarnessExtension,
  type PreResolvedToolEffect,
  type RuntimeHandle,
  type ToolDefinition,
} from "../shared.js";
import {
  createTurnId,
  parseConversationUserContent,
  ToolRegistry,
  validateSteerTurn,
} from "../kits/index.js";
import { CONVERSATION_EVENTS } from "../../protocol.js";
import type { ChannelMessage, EffectIntentRecord, JsonValue } from "@duya-ai/protocol";
import { buildCodingCapabilitySections } from "../prompt/sections.js";
import { getContextBase, hashText, MODEL_RESPONSE, modelAccessFingerprint, modelBinding, pendingModelRequest, persistModelRequest, requireModelRequestAccess, resumeModelRequest, type DurableModelRequest } from "../context/durable-request.js";
import { captureRequestContext, type PrefixSource } from "../context/request-stats.js";
import { estimatePromptDensity, resolveContextBudget, resolveProfileBudget } from "../context/budget.js";
import {
  applyObservationMask,
  chooseCompactionFit,
  maskOversizedObservations,
  planCodingCompaction,
  resolveCompactionPolicy,
  runCodingCompaction,
  runEpochCompaction,
  type CodingCompactionPolicy,
  type ViewProjectionOptions,
} from "../context/compaction.js";
import {
  deferStagedCompaction, discardStagedCompaction, maybeStageCompaction, tryInstallReadyStagedCompaction,
  settleStagedCompactionBeforePark, tryInstallStagedCompaction,
} from "../context/staged-compaction.js";
import {
  buildCancelCleanupEntries,
  buildStaleSteerNote,
  buildTrapDeniedNote,
  buildUnresolvedEffectNote,
} from "../context/notices.js";
import { applyCodingModelHooks, buildCodingModelRequest, prepareCodingModelContext } from "../context/prompt-builder.js";
import { projectCodingMessages } from "../context/projector.js";
import { planSkillCatalogWindow } from "../context/skill-catalog-window.js";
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
import { CONVERSATION_HISTORY_TOOL, conversationHistoryAllowed, conversationHistoryProjection, isCodingConversationHistoryTool } from "../tools/conversation-history.js";
import { resolveOutputLimit } from "../tools/output-limit.js";
import { renderProjectMemoryPrompt } from "../prompt/project-memory.js";
import { createContractMemoryTools, createMemoryTools, memoryResource } from "../tools/memory.js";
import { codingToolVisible } from "../tools/registry.js";
import { turnTransition } from "../../turn-state.js";
import { requirePinnedModelGrant } from "../subagents/model-profile.js";
import { publishDelegatedResult } from "../subagents/delegation.js";
import { recoverSubagentResult, resultFromAssistant, type SubagentResult } from "../subagents/results.js";
import {
  finalizeCodingToolResult,
  turnShellPreview,
  runCodingToolQueue,
  toToolResultEntry,
} from "./scheduler.js";

/**
 * Supplies current runtime notices. The context pipeline admits changed
 * values as runtime Entries before model assembly, outside the system prefix.
 */
export type CodingRuntimeNoticeProvider = (
  rt: RuntimeHandle<CodingControlState>,
) => Promise<string[]> | string[];

export type CodingRuntime = RuntimeHandle<CodingControlState>;
export type CodingTool = ToolDefinition;

/** Optional composition points for another Harness that owns its own interaction policy. */
export interface CodingActorAdapter {
  identity?: { protocol: string; traits?: readonly string[] };
  onReady?(rt: CodingRuntime): Promise<void>;
  /** Return null after handling the input, undefined to keep it, or a mapped input with an atomic admission patch. */
  routeInput?(msg: ChannelMessage, rt: CodingRuntime): Promise<null | undefined | {
    message: ChannelMessage;
    controlState?: CodingControlState;
    events?: CommitPatch<CodingControlState>["events"];
    alreadyAcknowledged?: boolean;
    /** Authenticated project notification, not a delegated user message. */
    trustedNotification?: boolean;
  }>;
  takeIdleInput?(rt: CodingRuntime): Promise<ChannelMessage | undefined> | ChannelMessage | undefined;
  /** The committed tool call that ended the turn, if any. */
  endTurn?(rt: CodingRuntime): string | undefined;
  /** Undefined defers publication until a later turn; a string replaces the default transcript summary. */
  delegationSummary?(rt: CodingRuntime): string | undefined;
  emitModelDeltas?: boolean;
}

export interface CodingActorOptions {
  adapter?: CodingActorAdapter;
  mentionResolvers?: readonly CodingMentionResolver[];
  modelProfile?: string;
  /**
   * Full replacement for the rendered system prompt.
   * When set, `prompt` is ignored.
   */
  systemPrompt?: string;
  /** Static prompt customizations used when `systemPrompt` is not set. */
  prompt?: CodingPromptOptions;
  /** Explicit base prompt revision. Changing it opts an existing actor into new instructions. */
  promptRevision?: string;
  loadProjectRules?: (rt: CodingRuntime) => Promise<{ text: string; paths: string[] }>;
  loadPromptSkills?: (rt: CodingRuntime) => Promise<NonNullable<NonNullable<CodingPromptOptions["capabilities"]>["skills"]>>;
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
  /** Optional maximum committed model calls per turn; otherwise no Coding-specific step limit. */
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
  state: () => CodingControlState,
): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerAll(baseTools);
  registry.registerFromExtensions(extensions);
  registry.freezeStaticPrefix();
  registry.setToolPolicy(() => {
    const policies = extensions.flatMap(extension => extension.toolPolicy?.(state()) ?? []);
    return policies.length ? tool => policies.every(policy => policy(tool)) : undefined;
  });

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
 * the runtime and atomic model, tool, and turn primitives.
 *
 * Zero dependency on `createReAct`: owns its loop, lazy DAG reads, prompt cache
 * boundaries, compaction anchor, parallel read-only tool scheduling, multi-trap
 * barrier + zombie trap revocation, and crash-recovery effect reuse.
 */
export function createCodingActor(
  options: CodingActorOptions = {},
): ActorLifecycle<CodingControlState> {
  const configuredMaxSteps = options.maxSteps;
  if (configuredMaxSteps !== undefined && (!Number.isSafeInteger(configuredMaxSteps) || configuredMaxSteps < 1)) {
    throw new RangeError("Coding Agent maxSteps must be a positive safe integer");
  }
  const modelProfile = options.modelProfile ?? "default";
  const promptEnv = resolvePromptEnvironment(options);
  const promptLayers: CodingSystemPromptLayers =
    options.systemPrompt !== undefined
      ? { globalPrefix: options.systemPrompt, sessionPrefix: "", staticPrefix: options.systemPrompt, projectRules: "" }
      : renderCodingSystemPromptLayers(promptEnv, {
        ...options.prompt, capabilities: undefined, extraSections: undefined,
      });
  const sessionSuffix = options.systemPrompt === undefined
    ? renderCodingSystemPromptLayers(promptEnv, {
      capabilities: { surfaceMode: options.prompt?.capabilities?.surfaceMode }, extraSections: options.prompt?.extraSections,
    }).sessionPrefix.slice(promptLayers.sessionPrefix.length).trim()
    : "";
  const configuredBase = {
    revision: options.promptRevision ?? (options.systemPrompt === undefined ? "default" : `configured:${hashText(options.systemPrompt)}`),
    global: promptLayers.globalPrefix,
    session: promptLayers.sessionPrefix,
    sessionSuffix,
  };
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

  async function reclaimTurnChildren(rt: RuntimeHandle<CodingControlState>, turnId: string | null): Promise<CodingControlState> {
    if (!turnId) return rt.state;
    const children = rt.state.managedChildren?.[turnId] ?? [];
    for (const childActorId of children) {
      try {
        await rt.kernel.actors.cancel({ child_actor_id: childActorId, force: true, reason: "parent turn cancelled" });
      } catch (error) {
        const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
        if (code !== "ACTOR_TERMINATED" && code !== "ACTOR_NOT_FOUND") throw error;
      }
    }
    const managedChildren = { ...rt.state.managedChildren };
    delete managedChildren[turnId];
    return { ...rt.state, managedChildren };
  }

  async function finishDelegatedTask(rt: RuntimeHandle<CodingControlState>): Promise<boolean> {
    const task = rt.state.delegatedTask;
    const status = rt.state.turnStatus;
    const legacy = !task && rt.state.subagentInbox?.taskActorId === rt.actorId;
    if ((!task && !legacy) || (status !== "completed" && status !== "cancelled" && status !== "failed")) return false;
    const customSummary = options.adapter?.delegationSummary?.(rt);
    if (options.adapter?.delegationSummary && customSummary === undefined) return false;
    const entries = await rt.readEntries({ limit: 100 });
    const failure = [...entries].reverse().find((entry) => entry.kind === "common.system_note" &&
      entry.data && typeof entry.data === "object" && !Array.isArray(entry.data) &&
      entry.data.detail && typeof entry.data.detail === "object" && !Array.isArray(entry.data.detail) &&
      entry.data.detail.turnId === rt.state.turnId)?.data as { detail?: { code?: string; message?: string } } | undefined;
    const resultStatus = status === "failed" &&
      ["STEP_BUDGET_EXHAUSTED", "CONTEXT_BUDGET_EXCEEDED", "QUOTA_EXCEEDED"].includes(failure?.detail?.code ?? "")
      ? "budget_exhausted" : status;
    const last = [...entries].reverse().find((entry) => entry.kind === "conversation.assistant_turn" &&
      entry.data && typeof entry.data === "object" && !Array.isArray(entry.data) && entry.data.turnId === rt.state.turnId);
    const data = last?.data;
    const blocks = data && typeof data === "object" && !Array.isArray(data) ? data.content : null;
    const summary = customSummary ?? (Array.isArray(blocks) ? blocks.flatMap((block) => {
      if (!block || typeof block !== "object" || Array.isArray(block)) return [];
      return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
    }).join("\n") : "");
    const failureMessage = typeof failure?.detail?.message === "string" ? failure.detail.message : undefined;
    if (!task) {
      await rt.commit({ terminal: true, terminalResult: terminalResult(
        [{ type: "text", text: summary || failureMessage || "Task completed" }], status !== "completed",
      ) });
      return true;
    }
    const result = resultFromAssistant(task.taskId, status === "completed"
      ? summary || "Task completed"
      : [failureMessage ?? `Task ${resultStatus}`, summary].filter(Boolean).join("\n"));
    await publishDelegatedResult(rt, task, { ...result, status: resultStatus,
      ...(failure?.detail?.code ? { failure_code: failure.detail.code } : {}) });
    if (task.mode === "one_shot") await rt.exitNormally(status === "cancelled" ? "cancelled" : "completed");
    else await rt.parkWithOutcome({ reason: "subagent_idle" });
    return true;
  }

  const mentionResolvers = options.mentionResolvers ?? [];
  function rejectedMention(seq: number, error: unknown): DraftEntryInput {
    return {kind:"common.system_note",data:{kind:"common.system_note",reason:"error",
      detail:{code:"INVALID_MENTION",channelSeq:seq,message:error instanceof Error?error.message:"Invalid mention"}}};
  }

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

      const content = parseConversationUserContent(s.payload);
      let mentions;
      try { mentions = await admitMentions(s.sender?.kind==="client"?s.payload:null,content,rt,mentionResolvers); }
      catch (error) { appendEntries.push(rejectedMention(s.seq,error)); continue; }
      appendEntries.push({
        kind: "conversation.user_msg",
        data: {
          kind: "conversation.user_msg",
          channelSeq: s.seq,
          content,
          ...(mentions.length?{mentions}:{}),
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

  function questionAnswerEntry(answer: NonNullable<CodingControlState["deferredQuestionAnswer"]>, turnId: string): DraftEntryInput {
    return { kind: "conversation.user_msg", data: { kind: "conversation.user_msg",
      channelSeq: answer.channelSeq, turnId, content: [{ type: "text", text: answer.text }] } };
  }

  // A background response is not a second tool result. Commit the receipt and
  // queue the actual user input together, so retries cannot duplicate it.
  async function admitBackgroundAnswer(rt: RuntimeHandle<CodingControlState>,
    msg: ChannelMessage, payload: import("../../protocol.js").InteractionResponsePayload, ackedSeqs: number[],
  ) {
    const pending = rt.state.backgroundInteraction!;
    const encoded = JSON.stringify(payload.cancelled === true ? null : payload.value);
    if (encoded.length > 8_192) {
      await rt.commit({ ackedSeqs, appendEntries: [{ kind: "common.system_note", data: {
        kind: "common.system_note", reason: "error",
        detail: { code: "QUESTION_ANSWER_TOO_LONG", message: "Background answer exceeds 8192 characters; send a shorter reply." },
      } }] });
      return;
    }
    const answer = {
      id: pending.id, channelSeq: msg.seq,
      text: `User reply to background question ${pending.id}: ${payload.cancelled === true ? "(dismissed without an answer)" : encoded}`,
    };
    const resolved: DraftEntryInput = { kind: "interaction.resolved",
      data: { kind: "interaction.resolved", id: pending.id, background: true } };
    if (rt.state.activeTurnId) {
      await rt.commit({
        controlState: { ...rt.state, backgroundInteraction: null, deferredQuestionAnswer: answer },
        appendEntries: [resolved], ackedSeqs,
      });
    } else {
      const turnId = createTurnId();
      const transition = turnTransition(rt.state, turnId, "streaming");
      await rt.commit({
        controlState: { ...transition.controlState, backgroundInteraction: null,
          deferredQuestionAnswer: undefined, phase: "running", activeTurnId: turnId, activeTurnSteps: 0 },
        appendEntries: [resolved, transition.entry, questionAnswerEntry(answer, turnId)], ackedSeqs,
      });
      await runCodingLoop(rt, false);
    }
  }

  async function runCodingLoop(
    rt: RuntimeHandle<CodingControlState>,
    startWithPendingTools: boolean,
  ): Promise<void> {
    const registry = buildToolRegistry(baseTools, rt.extensions, () => rt.state);
    const memoryAdapter = typeof (rt.kernel as { contracts?: { list?: unknown } }).contracts?.list === "function"
      ? createMemoryAdapter(rt.kernel) : undefined;
    const automation = rt.state.internalTurn;
    const maxSteps = automation && automation.id === rt.state.activeTurnId
      ? Math.min(configuredMaxSteps ?? Infinity, automation.maxModelSteps) : configuredMaxSteps;
    async function finishAtAdapterBoundary() {
      const turnId = rt.state.activeTurnId;
      if (!turnId || !options.adapter?.endTurn?.(rt)) return false;
      const transition = turnTransition(rt.state, turnId, "completed");
      await rt.commit({
        controlState: { ...transition.controlState, phase: "idle", activeTurnId: null,
          activeAssistantEntryId: null, activeTurnSteps: 0 },
        appendEntries: [transition.entry],
      });
      await finishDelegatedTask(rt);
      return true;
    }
    let loadedFingerprint: string | undefined;
    const readOnlyTools = new Set(
      registry.list().filter((t) => t.readOnly).map((t) => t.definition.name),
    );
    const artifactDir = resolveOutputLimit(options.outputLimit).artifactDir;
    const projectionOptions: ViewProjectionOptions = {
      minMaskTokens: resolveCompactionPolicy(options.compaction).minMaskTokens,
      readOnlyTools,
      artifactDir,
      actorId: rt.actorId,
    };
    let activeCallId: string | undefined;

    try {
      let runToolsFirst = startWithPendingTools && rt.state.pendingToolCalls.length > 0;

      for (;;) {
        if (!rt.state.pendingToolCalls.length && await finishAtAdapterBoundary()) return;
        if (rt.state.delegatedTask?.modelProfileRejected) throw new Error("Invalid explicit delegated model profile at spawn.");
        const now = Date.now();
        const grants = (await rt.kernel.actors.capabilities()).filter(grant =>
          grant.revoked_at_ms == null && (grant.expires_at_ms == null || grant.expires_at_ms > now));
        const pinned = rt.state.delegatedTask?.modelProfile;
        if (pinned) requirePinnedModelGrant(pinned, grants);
        const fingerprint = hashText(JSON.stringify(grants));
        const baseAccessFingerprint = await modelAccessFingerprint(rt, grants);
        if (fingerprint !== loadedFingerprint) {
          for (const extension of rt.extensions) {
            const refreshable = extension as HarnessExtension<CodingControlState> & { refresh?: (snapshot: typeof grants) => Promise<void> };
            if (extension.name === "mcp" && refreshable.refresh) await refreshable.refresh(grants);
          }
          loadedFingerprint = fingerprint;
        }
        const contractSlots = rt.kernel.contracts?.list?.() ?? {};
        const hasMemoryContract = Object.values(contractSlots).some(slot =>
          ["duya.memory.read/v1", "duya.memory.propose/v1", "duya.memory.trace/v1"].includes(
            slot.resolved_capability ?? slot.capability) && slot.kind === "resource" && typeof slot.resource === "string" && slot.resource.length > 0);
        if (hasMemoryContract) await memoryAdapter?.discover();
        const discoveredMemory = memoryAdapter?.bindings() ?? [];
        const memoryAccess = (base: string, bindings: readonly DiscoveredMemoryBinding[]) => hashText(JSON.stringify([base,
          bindings.map(binding => JSON.stringify([binding.binding_id, binding.resource, binding.scope.kind, binding.scope.id,
            [...binding.actions].sort(), binding.revocation_epoch ?? null])).sort()]));
        const accessFingerprint = hasMemoryContract ? memoryAccess(baseAccessFingerprint, discoveredMemory) : baseAccessFingerprint;
        projectionOptions.capabilityFingerprint = accessFingerprint;
        const legacyResource = hasMemoryContract ? undefined : memoryResource(grants);
        const memoryTools = hasMemoryContract && memoryAdapter ? createContractMemoryTools(memoryAdapter) :
          legacyResource ? createMemoryTools(legacyResource).filter(tool => grants.some(g =>
            g.policy === "allow" && tool.capability?.kind === "resources" &&
            tool.capability.targets.some(t => t.resource === g.resource_pattern && g.actions.includes(t.action)))) : [];
        const memoryNames = new Set(memoryTools.map(tool => tool.definition.name));
        registry.refreshExtensionTools([...rt.extensions, { name: "coding-memory-contract", tools: memoryTools }]);
        registry.setVisibility((tool) => (!isCodingConversationHistoryTool(tool) ||
          conversationHistoryAllowed(tool, rt.state, rt.baseEntryId)) && (!tool.definition.name.startsWith("memory_") || memoryNames.has(tool.definition.name)) && codingToolVisible(
          tool.capability, grants, rt.mounts, rt.workspace, options.defaultCwd ?? "/workspace",
        ));
        Object.assign(projectionOptions, conversationHistoryProjection(rt, registry.get(CONVERSATION_HISTORY_TOOL) ?? null));
        if (rt.state.capabilityFingerprint !== fingerprint) {
          const previous = rt.state.capabilityFingerprint;
          const visibleTools = registry.list().map((tool) => tool.definition.name);
          const permissions = grants.map((grant) => ({
            resource: grant.resource_pattern,
            actions: grant.actions,
            policy: grant.policy,
            constraints: grant.constraints,
            expiresAtMs: grant.expires_at_ms,
          }));
          const notice = previous
            ? `<capability_change>${JSON.stringify({ visibleTools, permissions })}</capability_change>`
            : undefined;
          await rt.commit({
            controlState: {
              ...rt.state,
              capabilityFingerprint: fingerprint,
              ...(notice ? { capabilityNotice: notice } : {}),
            },
            ...(notice ? { appendEntries: [{
              kind: "common.system_note",
              data: { kind: "common.system_note", reason: "config_changed", detail: {
                type: "capabilities_changed", visibleTools, permissions,
              } },
            }] } : {}),
          });
        }
        if (runToolsFirst) {
          runToolsFirst = false;
          if (rt.state.activeTurnId && rt.state.turnStatus !== "executing_tools") {
            const transition = turnTransition(rt.state, rt.state.activeTurnId, "executing_tools");
            await rt.commit({ controlState: transition.controlState, appendEntries: [transition.entry] });
          }
          const queueStatus = await runCodingToolQueue(rt, {
            assistantEntryId: rt.state.activeAssistantEntryId ?? "unknown",
            registry,
            extensions: rt.extensions,
            preResolvedEffects,
            outputLimit: options.outputLimit,
            collectMultipleTraps: options.collectMultipleTraps,
            trapBarrierMode,
            endAfterTool: (callId) => options.adapter?.endTurn?.(rt) === callId,
            onCallStart: (id) => {
              activeCallId = id;
            },
          });
          if (queueStatus !== "done") return;
          if (await finishAtAdapterBoundary()) return;
          await drainAndCommitSteers(rt);
        }

        if (rt.state.activeTurnId && rt.state.turnStatus !== "streaming") {
          const transition = turnTransition(rt.state, rt.state.activeTurnId, "streaming");
          await rt.commit({ controlState: transition.controlState, appendEntries: [transition.entry] });
        }

        // A response and its step are committed atomically. Resume pending tools
        // first, including those from the last admitted model call.
        const activeTurnSteps = rt.state.activeTurnSteps ?? 0;
        const recovery = rt.state.outputRecovery?.turnId === rt.state.activeTurnId ? rt.state.outputRecovery : null;
        if (maxSteps !== undefined && activeTurnSteps >= maxSteps) break;

        // Inject only after finishing the assistant's preceding tool batch.
        if (rt.state.backgroundInteraction && !rt.state.pendingToolCalls.length) {
          const answers = await rt.drainInbox(msg => msg.sender?.kind === "client" && msg.priority === "normal" &&
            isInteractionResponsePayload(msg.payload) && msg.payload.id === rt.state.backgroundInteraction?.id,
          { includeReady: true });
          for (const msg of answers) {
            if (isInteractionResponsePayload(msg.payload) && msg.payload.id === rt.state.backgroundInteraction?.id) {
              await admitBackgroundAnswer(rt, msg, msg.payload, [msg.seq]);
            } else await rt.commit({ ackedSeqs: [msg.seq] });
          }
        }
        const answer = rt.state.deferredQuestionAnswer;
        if (answer && rt.state.activeTurnId && !rt.state.pendingToolCalls.length) {
          await rt.commit({
            controlState: { ...rt.state, deferredQuestionAnswer: undefined },
            appendEntries: [questionAnswerEntry(answer, rt.state.activeTurnId)],
          });
        }

        // Lazy O(window) DAG read anchored at Coding Agent's own compactionAnchorId.
        let activeEntries = await rt.readEntries({
          stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null,
        });

        const pendingRequest = pendingModelRequest(rt);
        const profile = pendingRequest?.profile ?? pinned ?? rt.state.modelProfile;
        const binding = await modelBinding(rt, profile);
        // Alternate Harness adapters keep their previous staging defaults.
        const compactionPolicy = options.adapter && options.compaction?.precomputeTriggerRatio === undefined
          ? { ...options.compaction, precomputeTriggerRatio: resolveCompactionPolicy(options.compaction).hardTriggerRatio * 0.8 }
          : options.compaction;
        const policy = await resolveProfileBudget(rt.resources, profile, compactionPolicy);
        const context = resolveContextBudget(policy);
        for (const t of registry.list()) {
          if (t.readOnly) readOnlyTools.add(t.definition.name);
        }
        let record: DurableModelRequest;
        let request: ModelCompleteRequest;
        let fixedTokens: number;
        if (pendingRequest) {
          record = pendingRequest;
          if (record.requiredTools?.some(name => !registry.has(name))) {
            throw Object.assign(new Error("A tool in the outstanding request is unavailable"),
              { code: "MODEL_REQUEST_ACCESS_CHANGED" });
          }
          if (record.workspaceSources?.rules.length || record.workspaceSources?.skills.length) {
            const current = {
              rules: (await options.loadProjectRules?.(rt))?.paths ?? [],
              skills: (await options.loadPromptSkills?.(rt))?.map(skill => skill.location) ?? [],
            };
            if (record.workspaceSources.rules.some(path => !current.rules.includes(path)) ||
              record.workspaceSources.skills.some(path => !current.skills.includes(path))) {
              throw Object.assign(new Error("A workspace source in the outstanding request is unavailable"),
                { code: "MODEL_REQUEST_ACCESS_CHANGED" });
            }
          }
          request = resumeModelRequest(rt, pendingRequest, accessFingerprint, binding);
          fixedTokens = estimateRequestTokens({ ...request, messages: [] });
        } else {
          const notices = await resolveRuntimeNotices(rt, runtimeNotices);
          const base = getContextBase(rt, configuredBase);
          const liveSkills = options.systemPrompt === undefined ? await options.loadPromptSkills?.(rt) : undefined;
          const capabilities = { ...options.prompt?.capabilities, surfaceMode: undefined,
            ...(liveSkills ? { skills: liveSkills } : {}),
          };
          const capabilitySections = options.systemPrompt === undefined ? buildCodingCapabilitySections(capabilities) : [];
          const liveCapabilityParts = capabilitySections.map(({ id, body }) => ({
            id, text: `<${id}>\n${body.trim()}\n</${id}>`,
          }));
          const liveRules = options.systemPrompt === undefined ? await options.loadProjectRules?.(rt) : undefined;
          const projectRules = options.systemPrompt === undefined ? liveRules?.text ?? promptLayers.projectRules : "";

          let capabilityParts = liveCapabilityParts;
          const admitContext = async () => {
            const skillsPart = liveCapabilityParts.find(part => part.id === "skills");
            const skills = !options.adapter && options.systemPrompt === undefined
              ? liveSkills ?? options.prompt?.capabilities?.skills : undefined;
            const window = skills === undefined ? undefined : planSkillCatalogWindow({
              entries: activeEntries, anchor: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null,
              upstreamPrefix: [base.global.trim(), base.session.trim()],
              accessFingerprint, skills, rendered: skillsPart?.text ?? "",
            });
            capabilityParts = window
              ? liveCapabilityParts.filter(part => part.id !== "skills")
              : liveCapabilityParts;
            if (window?.text) capabilityParts = [{ id: "skills", text: window.text }, ...capabilityParts];
            const context = await prepareCodingModelContext({
              rt, entries: activeEntries, extensions: rt.extensions,
              extraDynamicNotices: window?.notice ? [...notices, window.notice] : notices,
              capabilityFingerprint: accessFingerprint,
            });
            const appendEntries = [window?.snapshot, context.noticeEntry].filter(
              (entry): entry is DraftEntryInput => entry !== undefined,
            );
            if (appendEntries.length) {
              await rt.commit({ appendEntries });
              activeEntries = await rt.readEntries({ stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null });
            }
            return context;
          };
          let admittedContext = await admitContext();
          const visibleToolNames = new Set(registry.list().map(tool => tool.definition.name).filter(name => memoryNames.has(name)));
          const startupBindings = hasMemoryContract ? discoveredMemory.filter(binding => binding.actions.includes("startup") &&
            binding.revocation_epoch !== undefined) : [];
          const legacyStartupResource = legacyResource && grants.some(grant => grant.resource_pattern === legacyResource &&
            grant.policy === "allow" && grant.actions.includes("startup")) ? legacyResource : undefined;
          const startupKey = startupBindings.length ? JSON.stringify(startupBindings.map(binding =>
            [binding.binding_id, binding.resource, binding.scope.kind, binding.scope.id, binding.revocation_epoch]).sort()) : legacyStartupResource;
          let memoryPrompt = "";
          if (startupKey && rt.state.startupMemory?.resource === startupKey) {
            // Freeze data, not the instructions for tools whose grants can change.
            memoryPrompt = renderProjectMemoryPrompt(visibleToolNames, rt.state.startupMemory.summary);
          } else if (startupKey && visibleToolNames.size && !rt.state.startupMemory) {
            const summaries: string[] = [];
            let startupAvailable = true;
            let startupAttempted = false;
            try {
              if (startupBindings.length && memoryAdapter) {
                startupAttempted = true;
                const perBinding = Math.max(1, Math.floor(2048 / startupBindings.length));
                let remaining = 2048;
                for (const binding of [...startupBindings].sort((a, b) => a.binding_id < b.binding_id ? -1 : a.binding_id > b.binding_id ? 1 : 0)) {
                  const label = startupBindings.length === 1 ? "" : `[${binding.scope.kind}:${binding.scope.id}]\n`;
                  const overhead = Buffer.byteLength(label) + (summaries.length ? 2 : 0);
                  if (remaining <= overhead) break;
                  const budget = Math.min(perBinding, remaining - overhead);
                  const reply = await memoryAdapter.startup({ binding_id: binding.binding_id, max_bytes: budget },
                    { idempotencyKey: `coding-memory-startup:${hashText(binding.binding_id)}` });
                  const value = reply.output;
                  const summary = value && typeof value === "object" && !Array.isArray(value) ? value.summary : undefined;
                  const epoch = value && typeof value === "object" && !Array.isArray(value) ? value.revocation_epoch : undefined;
                  if (epoch !== binding.revocation_epoch || typeof summary !== "string" || Buffer.byteLength(summary) > budget) {
                    throw new Error("Invalid or expired memory summary");
                  }
                  if (summary) {
                    summaries.push(label + summary);
                    remaining -= overhead + Buffer.byteLength(summary);
                  }
                }
              } else if (legacyStartupResource) {
                startupAttempted = true;
                const reply = await rt.kernel.invoke(legacyStartupResource, "startup", {}, { onTrap: "return_pending",
                  idempotencyKey: `coding-memory-startup:${accessFingerprint}:${rt.kernel.epoch}` });
                const value = reply.output;
                const summary = value && typeof value === "object" && !Array.isArray(value) ? value.summary : undefined;
                if (typeof summary !== "string" || Buffer.byteLength(summary) > 4096 || summary.split("\n").length > 61) throw new Error("Invalid memory summary");
                if (summary) summaries.push(summary);
              }
            } catch (error) {
              if (isCancelledError(error)) throw error;
              summaries.length = 0;
              startupAvailable = false;
            }
            const summary = startupAvailable && startupAttempted ? summaries.join("\n\n") : undefined;
            memoryPrompt = renderProjectMemoryPrompt(visibleToolNames, summary);
            if (startupAvailable) {
              await rt.commit({ controlState: { ...rt.state, startupMemory: { resource: startupKey, summary } } });
            }
          } else {
            // An expired snapshot must not come back, but current read paths may still be authorized.
            memoryPrompt = renderProjectMemoryPrompt(visibleToolNames);
          }
          const assemble = () => buildCodingModelRequest({
            globalSystemPrompt: base.global,
            sessionSystemPrompt: [
              base.session,
              capabilityParts.map(part => part.text).join("\n\n"),
              base.sessionSuffix,
              memoryPrompt,
            ].filter(Boolean).join("\n\n"),
            projectRulesPrompt: projectRules,
            rt,
            entries: activeEntries,
            tools: registry.modelToolDefs(),
            staticToolPrefixEndIndex: registry.staticPrefixEndIndex(),
            extensions: rt.extensions,
            context: admittedContext,
            projection: projectionOptions,
            deferHooks: true,
          });
          let draft = await assemble();
          const conversationTokens = estimateMessagesTokens(projectCodingMessages(activeEntries, {
            ...projectionOptions,
            maskBeforeEntryId: rt.state.observationMaskBeforeEntryId ?? null,
          }));
          fixedTokens = Math.max(0, estimateRequestTokens(draft) - conversationTokens);
          const compactionView = { entries: activeEntries, fixedTokens, policy, projection: projectionOptions };
          const decision = planCodingCompaction({
            ...compactionView, state: rt.state, nowMs: Date.now(), modelProfile: profile,
          });

          let rejectedFold = false;
          const hard = decision.viewTokens >= decision.budget * resolveCompactionPolicy(policy).hardTriggerRatio;
          const reread = async () => {
            activeEntries = await rt.readEntries({ stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null });
            admittedContext = await admitContext();
            draft = await assemble();
          };
          if (!options.adapter && decision.action !== "mask" && !hard && await tryInstallReadyStagedCompaction(rt, compactionView)) {
            await reread();
          } else if (decision.action === "mask") {
            const applied = await applyObservationMask(rt, activeEntries, decision.maskBeforeEntryId, {
              projection: projectionOptions, artifactDir,
            });
            if (applied) draft = await assemble();
            else rejectedFold = hard;
          } else if (decision.action === "fold" && (
            !rt.state.stagedCompaction || rt.state.stagedCompaction.state === "discarded" || hard
          )) {
            const fold = chooseCompactionFit(rt.state, activeEntries, {
              cutIndex: decision.cutIndex, policy, projection: projectionOptions, reason: "auto", blockingStartedAt: performance.now(),
              fit: { fixedTokens, currentMask: rt.state.observationMaskBeforeEntryId,
                density: estimatePromptDensity(activeEntries, profile) },
            });
            const installed = fold && (await tryInstallStagedCompaction(rt, compactionView, fold) ||
              await runEpochCompaction(rt, activeEntries, fold));
            if (installed || (hard && await maskOversizedObservations(rt, { ...compactionView, modelProfile: profile }))) {
              await reread();
            } else {
              rejectedFold = hard;
            }
          } else if (decision.action === "none" && decision.reason === "no_safe_boundary" && hard) {
            if (await maskOversizedObservations(rt, { ...compactionView, modelProfile: profile })) await reread();
          }

          await deferStagedCompaction(rt);
          const mentioned = await appendMentionContext(draft, rt, mentionResolvers, activeEntries);
          const changesByHook: string[] = [];
          const hookedRequest = await applyCodingModelHooks(structuredClone(mentioned), rt, rt.extensions,
            name => changesByHook.push(name));
          const modelReq: ModelCompleteRequest = {
            ...hookedRequest,
            ...(hookedRequest.tools ? { tools: hookedRequest.tools.filter(tool => registry.allowsModelDefinition(tool.name)) } : {}),
            ...(recovery?.pending ? { messages: [...hookedRequest.messages, {
              role: "user", content: [{ type: "text", text:
                "[Runtime recovery] The previous generation hit the output limit and was discarded. Continue from the confirmed history, do not repeat completed actions, and keep the next response concise. If a tool is required, emit only one short complete call; split large changes into steps." }],
            }] } : {}),
          };
          const outputLimit = context.knownWindow || policy.maxOutputTokens || policy.outputReserveTokens
            ? Math.min(modelReq.maxTokens ?? context.outputReserve, context.outputReserve)
            : modelReq.maxTokens;
          const inputTokens = estimateRequestTokens(modelReq);
          // Keep raw counts for calibration, and use the calibrated value for admission.
          const guardedInput = Math.ceil(inputTokens * estimatePromptDensity(activeEntries, profile));
          if (context.knownWindow && (guardedInput > context.inputLimit || rejectedFold)) {
            const message = rejectedFold
              ? "Could not compact below the safe input watermark. Narrow the tool output or start a new session with smaller attachments."
              : `Coding context exceeds the estimated input limit (${context.inputLimit} tokens). Compact the session or start a new session with smaller attachments.`;
            const turnId = rt.state.activeTurnId;
            const transition = turnId ? turnTransition(rt.state, turnId, "failed") : null;
            await rt.commit({
              controlState: {
                ...(transition?.controlState ?? rt.state),
                phase: "idle",
                activeTurnId: null,
                activeTurnSteps: 0,
                activeAssistantEntryId: null,
              },
              appendEntries: [...(transition ? [transition.entry] : []), {
                kind: "common.system_note",
                data: {
                  kind: "common.system_note",
                  reason: "error",
                  detail: { code: "CONTEXT_BUDGET_EXCEEDED", message, turnId, inputTokens: guardedInput, inputLimit: context.inputLimit },
                },
              }],
              events: [{
                event_type: CONVERSATION_EVENTS.TURN_FAILED,
                payload: { code: "CONTEXT_BUDGET_EXCEEDED", message, turn_id: turnId },
              }],
            });
            await finishDelegatedTask(rt);
            return;
          }

          const finalRequest = {
            ...modelReq,
            ...(outputLimit !== undefined ? { maxTokens: outputLimit } : {}),
            ...(rt.state.reasoningEffort ? { reasoningEffort: rt.state.reasoningEffort } : {}),
          };
          const mcpNames = new Set(rt.extensions.filter(extension => extension.name === "mcp")
            .flatMap(extension => (extension.tools ?? []).map(tool => tool.definition.name)));
          const isMcp = (name: string) => {
            if (mcpNames.has(name)) return true;
            const capability = registry.get(name)?.capability;
            return capability?.kind === "resources" && capability.targets.length > 0
              && capability.targets.every(target => target.resource.startsWith("/ext/mcp/"));
          };
          const systemText = typeof finalRequest.system === "string"
            ? [finalRequest.system] : (finalRequest.system ?? []).map(part => part.text);
          const inSystem = (text: string) => Boolean(text) && systemText.some(part => part.includes(text));
          const mentionBlocks = mentioned !== draft ? mentioned.messages.at(-1)?.content : undefined;
          const visibleMentions = mentionBlocks?.filter(block => block.type === "text" && finalRequest.messages.some(message =>
            message.content.some(part => part.type === "text" && part.text === block.text))) ?? [];
          const extensionSources = Object.fromEntries(Object.entries(admittedContext.pinnedSources ?? {})
            .map(([name, texts]) => [name, texts.filter(inSystem)] as const)
            .filter(([, texts]) => texts.length));
          ({ record, request } = await persistModelRequest(rt, finalRequest, {
            profile, accessFingerprint, modelBinding: binding, isMcp,
            workspaceSources: { rules: liveRules?.paths ?? [], skills: liveSkills?.map(skill => skill.location) ?? [] },
            requiredTools: finalRequest.tools?.filter(tool => registry.has(tool.name)).map(tool => tool.name),
            stream: options.adapter?.emitModelDeltas !== false, purpose: "turn",
            estimates: captureRequestContext(finalRequest, context, inputTokens, outputLimit, isMcp, [
              { text: projectRules.trim(), category: "projectRules" },
              { text: memoryPrompt, category: "memory" },
              ...capabilityParts.flatMap<PrefixSource>(({ id, text }) => id === "skills" || id === "memory" ? [{ text, category: id }] : []),
              ...admittedContext.pinnedPrefix.map(text => ({ text, category: "runtimeContext" as const })),
            ], guardedInput),
            context: { base, sources: {
              ...(inSystem(projectRules.trim()) ? { projectRules } : {}),
              ...Object.fromEntries(capabilityParts.filter(part => inSystem(part.text)).map(({ id, text }) => [id, text])),
              ...(inSystem(memoryPrompt) ? { memory: memoryPrompt } : {}),
              ...extensionSources,
              ...(changesByHook.length ? { modelHooks: {
                names: changesByHook,
                system: JSON.stringify(hookedRequest.system) !== JSON.stringify(mentioned.system)
                  ? hashText(JSON.stringify(hookedRequest.system ?? null)) : null,
                messages: hookedRequest.messages.flatMap((message, index) =>
                  JSON.stringify(message) !== JSON.stringify(mentioned.messages[index])
                    ? [hashText(JSON.stringify(message))] : []),
                tools: JSON.stringify(hookedRequest.tools) !== JSON.stringify(mentioned.tools)
                  ? hashText(JSON.stringify(hookedRequest.tools ?? null)) : null,
              } } : {}),
              ...(visibleMentions.length ? { mentions: visibleMentions } : {}),
            } },
          }));
        }
        const compactionView = { entries: activeEntries, fixedTokens, policy, projection: projectionOptions };
        // Admission and dispatch are separate commits/syscalls; revoke access
        // if it changed while hooks, budgeting or persistence were running.
        if (hasMemoryContract) await memoryAdapter?.discover();
        const freshBaseAccess = await modelAccessFingerprint(rt);
        const freshAccess = hasMemoryContract ? memoryAccess(freshBaseAccess, memoryAdapter?.bindings() ?? []) : freshBaseAccess;
        requireModelRequestAccess(record, freshAccess, await modelBinding(rt, profile));
        const { callId, response } = await invokeModel(rt, profile, request, {
          idempotencyKey: record.idempotencyKey,
          requireReconciliation: true,
          stream: record.stream,
          emitDeltas: options.adapter?.emitModelDeltas,
          onStart: (id) => { activeCallId = id; },
        });
        if (response.stopReason === "max_tokens") {
          // Provider adapters may surface usable-looking blocks even when the
          // turn stopped in the middle of a parallel tool batch. None is admitted.
          const turnId = rt.state.activeTurnId;
          if (!turnId) throw Object.assign(new Error("Model output reached the token limit."), { code: "MODEL_OUTPUT_TRUNCATED" });
          const retry = !recovery && (maxSteps === undefined || activeTurnSteps + 1 < maxSteps);
          const transition = turnTransition(rt.state, turnId, retry ? "streaming" : "failed");
          const message = recovery
            ? "The model reached its output limit again. Incomplete output was discarded and none of its tool calls ran. Send a shorter next step to continue from the saved results."
            : "The model reached its output limit without room for a recovery attempt. Incomplete output was discarded and none of its tool calls ran. Send a shorter next step to continue.";
          const code = "MODEL_OUTPUT_TRUNCATED";
          await rt.commit({
            controlState: {
              ...transition.controlState,
              phase: retry ? "running" : "idle",
              turnCount: rt.state.turnCount + 1,
              activeTurnId: retry ? turnId : null,
              activeTurnSteps: retry ? activeTurnSteps + 1 : 0,
              activeAssistantEntryId: null,
              pendingToolCalls: [],
              pendingTrap: null,
              pendingTraps: [],
              pendingModelRequest: null,
              lastModelCallAtMs: Date.now(),
              outputRecovery: retry ? { turnId, pending: true } : null,
            },
            appendEntries: [transition.entry, {
              kind: MODEL_RESPONSE,
              // Correlating the discarded response also clears its ephemeral UI stream.
              data: { requestId: record.requestId, sourceCallId: callId, callId, stopReason: response.stopReason,
                status: "discarded", code, retry, ...(response.usage ? { usage: response.usage as unknown as JsonValue } : {}) },
            }, ...(!retry ? [{
              kind: "common.system_note",
              data: { kind: "common.system_note", reason: "error", detail: { code, message, turnId } },
            }] : [])],
            events: retry ? [] : [{ event_type: CONVERSATION_EVENTS.TURN_FAILED,
              payload: { code, message, turn_id: turnId } }],
          });
          if (retry) {
            await drainAndCommitSteers(rt);
            continue;
          }
          await finishDelegatedTask(rt);
          return;
        }
        const toolCalls = extractToolCalls(response.content);
        const assistantEntryId = `e_${crypto.randomUUID()}`;
        const turnId = rt.state.activeTurnId;
        const transition = turnId ? turnTransition(rt.state, turnId, toolCalls.length > 0 ? "executing_tools" : "completed") : null;

        await rt.commit({
          controlState: {
            ...(transition?.controlState ?? rt.state),
            phase: toolCalls.length > 0 ? "running" : "idle",
            turnCount: rt.state.turnCount + 1,
            activeTurnSteps: toolCalls.length > 0 ? activeTurnSteps + 1 : 0,
            activeTurnId: toolCalls.length > 0 ? turnId : null,
            activeAssistantEntryId: toolCalls.length > 0 ? assistantEntryId : null,
            pendingToolCalls: toolCalls,
            pendingTrap: null,
            pendingTraps: [],
            lastModelCallAtMs: Date.now(),
            pendingModelRequest: null,
            outputRecovery: toolCalls.length > 0 && recovery ? { ...recovery, pending: false } : null,
          },
          appendEntries: [
            ...(transition ? [transition.entry] : []),
            {
              entryId: assistantEntryId,
              kind: "conversation.assistant_turn",
              data: {
                kind: "conversation.assistant_turn",
                sourceCallId: callId,
                modelProfile: profile,
                ...(turnId ? { turnId } : {}),
                content: response.content,
                stopReason: response.stopReason,
                usage: response.usage,
                codingContext: record.estimates,
                modelRequestId: record.requestId,
                ...(!options.adapter && !rt.state.delegatedTask && toolCalls.length === 0 && response.stopReason === "end_turn"
                  ? { forkCheckpoint: rt.checkpointSeq + 1 } : {}),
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

        // A parallel file-read batch can add several thousand tokens in one
        // step. Stage before execution and overlap only with tool work or idle.
        const fileReads = toolCalls.filter(call => call.toolName === "read").length;
        if (!rt.state.delegatedTask && (!toolCalls.length || fileReads > 0 || toolCalls.some(call =>
          call.toolName === "bash" && call.input.background !== true))) {
          const entries = await rt.readEntries({ stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null });
          await maybeStageCompaction(rt, { ...compactionView, entries }, Math.min(7_500, fileReads * 2_500)).catch(() => {});
        }

        if (toolCalls.length === 0) {
          await finishDelegatedTask(rt);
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
          endAfterTool: (callId) => options.adapter?.endTurn?.(rt) === callId,
          onCallStart: (id) => {
            activeCallId = id;
          },
        });
        if (queueStatus !== "done") {
          await discardStagedCompaction(rt);
          return;
        }

        if (await finishAtAdapterBoundary()) return;
        await drainAndCommitSteers(rt);
      }

      await deferStagedCompaction(rt);
      const message =
        `Coding Agent reached the ${maxSteps}-step limit. Send a new message to continue from the saved results.`;
      const detail = {
        code: "STEP_BUDGET_EXHAUSTED",
        message,
        turnId: rt.state.activeTurnId,
        stepsUsed: rt.state.activeTurnSteps ?? 0,
        maxSteps,
      };
      const transition = rt.state.activeTurnId ? turnTransition(rt.state, rt.state.activeTurnId, "failed") : null;
      await rt.commit({
        controlState: {
          ...(transition?.controlState ?? rt.state),
          phase: "idle",
          activeTurnId: null,
          activeTurnSteps: 0,
          activeAssistantEntryId: null,
          pendingToolCalls: [],
          pendingTrap: null,
          pendingTraps: [],
          pendingInteraction: null,
        },
        appendEntries: [...(transition ? [transition.entry] : []), {
          kind: "common.system_note",
          data: { kind: "common.system_note", reason: "error", detail },
        }],
        events: [{
          event_type: CONVERSATION_EVENTS.TURN_FAILED,
          payload: {
            code: detail.code,
            message,
            turn_id: detail.turnId,
            steps_used: detail.stepsUsed,
            max_steps: maxSteps,
          },
        }],
      });
      await finishDelegatedTask(rt);
    } catch (err) {
      await discardStagedCompaction(rt);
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
        const pendingRequestId = rt.state.pendingModelRequest;
        const cancelledState = await reclaimTurnChildren(rt, rt.state.activeTurnId);
        const transition = rt.state.activeTurnId ? turnTransition(cancelledState, rt.state.activeTurnId, "cancelled") : null;
        await rt.commit({
          controlState: {
            ...(transition?.controlState ?? rt.state),
            phase: "idle",
            activeTurnId: null,
            activeTurnSteps: 0,
            activeAssistantEntryId: null,
            pendingModelRequest: null,
            pendingToolCalls: [],
            pendingTrap: null,
            pendingTraps: [],
            pendingInteraction: null,
          },
          appendEntries: [...cleanupEntries, ...(transition ? [transition.entry] : []), ...(pendingRequestId ? [{
            kind: MODEL_RESPONSE, data: { requestId: pendingRequestId, status: "cancelled" },
          }] : [])],
          events: [
            {
              event_type: CONVERSATION_EVENTS.TURN_CANCELLED,
              payload: { source_call_id: err.callId ?? activeCallId ?? null },
            },
          ],
        });
        await finishDelegatedTask(rt);
        return;
      }
      if (rt.state.activeTurnId) {
        const pendingRequestId = rt.state.pendingModelRequest;
        const transition = turnTransition(rt.state, rt.state.activeTurnId, "failed");
        const message = err instanceof Error ? err.message : String(err);
        const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
        await rt.commit({
          controlState: { ...transition.controlState, phase: "idle", activeTurnId: null, activeTurnSteps: 0,
            activeAssistantEntryId: null, pendingModelRequest: null, pendingToolCalls: [], pendingTrap: null, pendingTraps: [], pendingInteraction: null },
          appendEntries: [transition.entry, ...(pendingRequestId ? [{
            kind: MODEL_RESPONSE, data: { requestId: pendingRequestId, status: "failed", ...(typeof code === "string" ? { code } : {}) },
          }] : []), { kind: "common.system_note", data: {
            kind: "common.system_note", reason: "error", detail: { turnId: transition.controlState.turnId, message,
              ...(typeof code === "string" ? { code } : {}) },
          } }],
          events: [{ event_type: CONVERSATION_EVENTS.TURN_FAILED, payload: { turn_id: transition.controlState.turnId, message } }],
        });
        await finishDelegatedTask(rt);
        return;
      }
      throw err;
    }
  }

  async function resumeInterruptedWait(rt: RuntimeHandle<CodingControlState>): Promise<void> {
    if (rt.state.turnStatus === "waiting_for_actors" &&
        rt.state.pendingToolCalls.some((call) => call.toolName === "wait_agent")) {
      await runCodingLoop(rt, true);
    }
  }

  async function receiveChildReport(rt: RuntimeHandle<CodingControlState>, msg: ChannelMessage, id: string, entry: DraftEntryInput) {
    const child = rt.state.childAgents?.[id];
    if (!child || child.reportedTaskId === child.taskId) {
      await rt.commit({ ackedSeqs: [msg.seq] });
      return;
    }
    const data = entry.data as { status?: string };
    const needsTriage = data.status === "failed" || data.status === "budget_exhausted";
    await rt.commit({
      ackedSeqs: [msg.seq], appendEntries: [entry],
      controlState: { ...rt.state, childAgents: { ...rt.state.childAgents, [id]: { ...child, reportedTaskId: child.taskId } },
        ...(needsTriage && !child.triageAssignment && !rt.state.activeTurnId && rt.state.turnStatus !== "cancelled" &&
          !rt.state.delegatedTask && !options.adapter
          ? { pendingSubagentTriage: true } : {}) },
    });
    await resumeInterruptedWait(rt);
  }

  function pendingShellWait(rt: RuntimeHandle<CodingControlState>) {
    const waiting = rt.state.shellWait;
    return waiting && waiting.turnId === rt.state.activeTurnId &&
      rt.state.pendingToolCalls.some(call => call.toolCallId === waiting.toolCallId && call.toolName === "bash_wait")
      ? waiting : undefined;
  }

  return {
    initialState(): CodingControlState {
      return {
        protocol: options.adapter?.identity?.protocol ?? CODING_PROTOCOL_ID,
        traits: [...(options.adapter?.identity?.traits ?? CODING_TRAITS)],
        schemaVersion: 1,
        modelProfile,
        phase: "idle",
        turnCount: 0,
        activeTurnId: null,
        turnId: null,
        turnStatus: "idle",
        activeTurnSteps: 0,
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
        if (eff.idempotency_key.startsWith("coding-model:")) {
          // An interrupted completion may already be billable. Keep the
          // ledger UNKNOWN until there is evidence for reconciliation.
          continue;
        }
        if (eff.resource === "/process" && eff.action === "run") {
          // The shell may already have made a filesystem or external change.
          // Leave the ledger UNKNOWN; only explicit reconciliation with evidence
          // may reopen the intent. In particular, do not re-run it with a new key.
          preResolvedEffects.set(eff.idempotency_key, {
            ok: false,
            output: { status: "unknown", error_code: "EFFECT_UNKNOWN" },
            error: "Shell outcome is unknown after interruption. Do not rerun automatically; inspect side effects first.",
          });
          continue;
        }
        await recoverEffect(rt.kernel, {
          idempotencyKey: eff.idempotency_key,
          resolution: "confirmed_not_executed",
          evidence: { reason: "coding_agent_restart_reconcile" },
        });
        notes.push(
          buildUnresolvedEffectNote({
            idempotencyKey: eff.idempotency_key,
            resource: eff.resource,
            action: eff.action,
            resolution: "confirmed_not_executed",
          }),
        );
      }
      if (notes.length > 0) {
        await rt.commit({ appendEntries: notes });
      }
    },

    hasIdleWork(rt) {
      return rt.state.phase === "idle" && !rt.state.activeTurnId &&
        (rt.state.pendingSubagentTriage || rt.extensions.some(extension => extension.hooks?.hasIdleWork?.(rt.state)));
    },

    async runIdleWork(rt, inboxStillEmpty) {
      if (rt.state.phase !== "idle" || rt.state.activeTurnId) return false;
      if (rt.state.pendingSubagentTriage) {
        if (!await inboxStillEmpty()) return false;
        const turnId = createTurnId();
        const transition = turnTransition(rt.state, turnId, "streaming");
        await rt.commit({
          controlState: { ...transition.controlState, phase: "running", activeTurnId: turnId,
            activeTurnSteps: 0, activeAssistantEntryId: null, pendingSubagentTriage: false,
            internalTurn: { id: turnId, maxModelSteps: 4, kind: "subagent_triage" } },
          appendEntries: [transition.entry],
        });
        await runCodingLoop(rt, false);
        return true;
      }
      for (const extension of rt.extensions) {
        if (!extension.hooks?.hasIdleWork?.(rt.state)) continue;
        const turnId = createTurnId();
        const claimed = await extension.hooks.nextIdleTurn?.(rt, turnId);
        if (!claimed) continue;
        if (!await inboxStillEmpty()) return false;
        const transition = turnTransition(claimed.state, turnId, "streaming");
        await rt.commit({
          controlState: { ...transition.controlState, phase: "running", activeTurnId: turnId,
            activeTurnSteps: 0, activeAssistantEntryId: null,
            internalTurn: { id: turnId, maxModelSteps: claimed.maxModelSteps } },
          appendEntries: [...(claimed.entries ?? []), transition.entry],
        });
        await runCodingLoop(rt, false);
        return true;
      }
      return false;
    },

    async onBeforeIdlePark(rt) {
      await settleStagedCompactionBeforePark(rt);
      let input: ChannelMessage | undefined;
      while (!rt.state.activeTurnId && (input = await options.adapter?.takeIdleInput?.(rt))) {
        await this.onMessage(input, rt);
      }
    },

    async onResume(rt: RuntimeHandle<CodingControlState>): Promise<void> {
      await options.adapter?.onReady?.(rt);
      await discardStagedCompaction(rt);
      if (await finishDelegatedTask(rt)) return;
      const traps = activePendingTraps(rt.state);
      if (
        rt.state.phase === "running" &&
        !rt.state.subagentInbox?.wait &&
        (rt.state.turnStatus !== "waiting_for_actors" ||
          rt.state.pendingToolCalls.some((call) => call.toolName === "wait_agent") || Boolean(pendingShellWait(rt))) &&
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
      const routed = await options.adapter?.routeInput?.(msg, rt);
      if (routed === null) return;
      if (routed) msg = routed.message;
      const ackedSeqs = routed?.alreadyAcknowledged ? [] : [msg.seq];
      const payload = (msg.payload ?? {}) as Record<string, unknown>;
      const traps = activePendingTraps(rt.state);
      const pendingInteraction = rt.state.pendingInteraction ?? null;

      const processNotice = processInboxEntry(msg);
      if (processNotice) {
        const waiting = pendingShellWait(rt);
        await rt.commit({ appendEntries: [processNotice], ackedSeqs: [msg.seq] });
        if (waiting?.jobId === payload.job_id) await runCodingLoop(rt, true);
        else await resumeInterruptedWait(rt);
        return;
      }

      const legacy = rt.state.subagentInbox;
      const receipt = legacy ? readReceipt(msg) : undefined;
      if (receipt && legacy?.children?.[receipt.actorId]) {
        const { actorId, receipt: result } = receipt;
        if (legacy.results?.[actorId]) {
          await rt.commit({ ackedSeqs: [msg.seq] });
          return;
        }
        const wait = legacy.wait;
        const resume = wait?.actorId === actorId && wait.turnId === rt.state.activeTurnId;
        const pendingToolCalls = resume
          ? rt.state.pendingToolCalls.filter(call => call.toolCallId !== wait.toolCallId) : rt.state.pendingToolCalls;
        await rt.commit({
          controlState: { ...rt.state, pendingToolCalls, subagentInbox: {
            ...legacy, results: { ...legacy.results, [actorId]: result }, ...(resume ? { wait: undefined } : {}),
          } },
          appendEntries: [subagentInboxEntry(actorId, result, msg.created_at_ms),
            ...(resume ? [waitResult(wait.toolCallId, actorId, result)] : [])],
          ackedSeqs: [msg.seq],
        });
        if (resume) await runCodingLoop(rt, pendingToolCalls.length > 0);
        return;
      }

      // Authenticated child receipts and Kernel exit notifications are not user messages.
      if (msg.sender?.kind === "actor" && payload.kind === "coding.subagent_result") {
        const report = childReportEntry(msg, rt.state);
        if (report) await receiveChildReport(rt, msg, msg.sender.id, report);
        else await rt.commit({ ackedSeqs });
        return;
      }
      const exit = readReceipt(msg);
      if (exit) {
        const id = exit.actorId;
        const child = rt.state.childAgents?.[id];
        if (!child || child.reportedTaskId === child.taskId) {
          await rt.commit({ ackedSeqs });
          return;
        }
        const summary = "Child exited without sending a confirmed result. Inspect committed progress before continuing.";
        const fallback: SubagentResult = { task_id: child.taskId, status: "failed", summary,
          changed_files: [], verification: [], artifacts: [], open_questions: [] };
        const result = exit.receipt.status === "completed" && exit.receipt.summary
          ? { ...fallback, status: "completed" as const, summary: exit.receipt.summary }
          : await recoverSubagentResult(rt.kernel.actors, id, child.taskId,
            { status: "failed", reason: summary }).catch(() => fallback);
        await receiveChildReport(rt, msg, id, buildChildReport(id, child, result, true));
        return;
      }

      let delegatedTask = rt.state.delegatedTask;
      let delegationProfileError: string | undefined;
      if (!routed?.trustedNotification && payload.kind === "user_msg" && msg.sender?.kind === "actor") {
        const raw = payload.delegation;
        const delegation = raw && typeof raw === "object" && !Array.isArray(raw)
          ? raw as Record<string, unknown> : null;
        if (delegation && typeof delegation.task_id === "string" && delegation.task_id.length > 0 &&
            delegation.task_id.length <= 256 && (delegation.mode === "one_shot" || delegation.mode === "reusable")) {
          // The Kernel reserves the init: namespace for the spawn transaction.
          // A normal actor-to-actor message must not grant one-shot exit authority.
          const initial = !delegatedTask && msg.seq === 1 && msg.priority === "normal" &&
            msg.idempotency_key.startsWith("init:") &&
            msg.causation_ref?.startsWith(`${msg.sender.id}:`) === true;
          const followup = delegatedTask?.mode === "reusable" && delegation.mode === "reusable" &&
            delegatedTask.parentActorId === msg.sender.id && msg.correlation_id === delegation.task_id;
          if (!initial && !followup) { await rt.commit({ ackedSeqs: [msg.seq] }); return; }
          let pinnedProfile = delegatedTask?.modelProfile;
          let rejectedPin = delegatedTask?.modelProfileRejected === true;
          if (Object.hasOwn(delegation, "model_profile")) {
            const requested = delegation.model_profile;
            if (!initial) {
              delegationProfileError = "Only the initial spawn envelope can select a delegated model profile.";
            } else if (typeof requested === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(requested)) {
              pinnedProfile = requested;
            } else {
              rejectedPin = true;
            }
          }
          if (rejectedPin) delegationProfileError = "Invalid explicit delegated model profile at spawn.";
          delegatedTask = { parentActorId: msg.sender.id, taskId: delegation.task_id, mode: delegation.mode,
            ...(pinnedProfile ? { modelProfile: pinnedProfile } : {}),
            ...(rejectedPin ? { modelProfileRejected: true } : {}) };
        } else if (delegatedTask) { await rt.commit({ ackedSeqs: [msg.seq] }); return; }
      } else if (!routed?.trustedNotification && delegatedTask && msg.priority !== "control") {
        await rt.commit({ ackedSeqs: [msg.seq] });
        return;
      }

      if (msg.priority === "control" && msg.sender?.kind === "system" && msg.sender.id === "kernel" &&
          payload.kind === "cancelled" && rt.state.activeTurnId) {
        await rt.cancelTraps(traps.map(trap => trap.trapId));
        const cancelledState = await reclaimTurnChildren(rt, rt.state.activeTurnId);
        const transition = turnTransition(cancelledState, rt.state.activeTurnId, "cancelled");
        await rt.commit({
          controlState: {
            ...transition.controlState,
            ...(legacy?.wait ? { subagentInbox: { ...legacy, wait: undefined } } : {}),
            phase: "idle", activeTurnId: null, activeTurnSteps: 0,
            activeAssistantEntryId: null, pendingToolCalls: [], pendingTrap: null,
            pendingTraps: [], pendingInteraction: null,
          },
          appendEntries: [...buildCancelCleanupEntries(rt.state.pendingToolCalls, undefined, { reason: "cancelled" }), transition.entry],
          events: [{ event_type: CONVERSATION_EVENTS.TURN_CANCELLED, payload: { turn_id: transition.controlState.turnId } }],
          ackedSeqs: [msg.seq],
        });
        await finishDelegatedTask(rt);
        return;
      }

      if (isInteractionResponsePayload(payload) && payload.id === rt.state.backgroundInteraction?.id) {
        if (msg.sender?.kind === "client" && msg.priority === "normal" && !routed?.trustedNotification) {
          await admitBackgroundAnswer(rt, msg, payload, ackedSeqs);
        } else await rt.commit({ ackedSeqs });
        await resumeInterruptedWait(rt);
        return;
      }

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

      // Late or duplicated replies must not become ordinary chat messages.
      if (isInteractionResponsePayload(payload)) {
        await rt.commit({ ackedSeqs });
        await resumeInterruptedWait(rt);
        return;
      }

      if (msg.priority === "control" && payload.kind === "trap_resolved") {
        const target = traps.find((trap) => trap.trapId === payload.trap_id);
        const decision = payload.decision;
        if (!target || (decision !== "approve" && decision !== "deny")) {
          // An in-flight tool can consume its approval before this wakeup arrives.
          await rt.commit({ ackedSeqs: [msg.seq] });
          await resumeInterruptedWait(rt);
          return;
        }
        const remainingTraps = traps.filter((t) => t.trapId !== target.trapId);
        const remainingCalls = rt.state.pendingToolCalls.filter(
          (tc) => tc.toolCallId !== target.toolCallId,
        );
        const registry = buildToolRegistry(baseTools, rt.extensions, () => rt.state);
        const tool = registry.get(target.toolName);
        if (decision === "approve" && tool?.retryOnApproval) {
          // Compound tools resume with the original key, not merely the result of one nested syscall.
          const state = {
            ...rt.state, pendingTrap: remainingTraps[0] ?? null, pendingTraps: remainingTraps,
            phase: remainingTraps.length ? "awaiting_trap" as const : "running" as const,
          };
          if (remainingTraps.length) {
            await rt.parkForTraps(remainingTraps, { mode: "all", patch: { controlState: state, ackedSeqs: [msg.seq] } });
          } else {
            await rt.commit({ controlState: state, ackedSeqs: [msg.seq] });
            await runCodingLoop(rt, true);
          }
          return;
        }
        let activeCallId: string | undefined;

        const shellPreview = turnShellPreview(rt.state);
        const appendEntries: DraftEntryInput[] = [];
        try {
          if (decision === "approve") {
            if (!registry.policyAllowsName(target.toolName)) throw new Error("Tool is disabled by the active session policy");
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
            const result = {
              toolCallId: target.toolCallId,
              toolName: target.toolName,
              callId: res.call_id,
              ok: normalized.ok,
              output: normalized.output,
              ...(normalized.error ? { error: normalized.error } : {}),
            };
            await resolveCodingProcessResult(
              rt, result, rt.state.pendingToolCalls.find(call => call.toolCallId === target.toolCallId)?.input,
              rt.state.activeAssistantEntryId,
            );
            const finalized = await finalizeCodingToolResult(result, rt, rt.extensions, options.outputLimit, shellPreview);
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
            const cancelledState = await reclaimTurnChildren(rt, rt.state.activeTurnId);
            const transition = rt.state.activeTurnId ? turnTransition(cancelledState, rt.state.activeTurnId, "cancelled") : null;
            await rt.commit({
              controlState: {
                ...(transition?.controlState ?? rt.state),
                phase: "idle",
                activeTurnId: null,
                activeTurnSteps: 0,
                activeAssistantEntryId: null,
                pendingToolCalls: [],
                pendingTrap: null,
                pendingTraps: [],
              },
              appendEntries: [...buildCancelCleanupEntries(
                rt.state.pendingToolCalls,
                err.callId ?? activeCallId,
                { message: err.message },
              ), ...(transition ? [transition.entry] : [])],
              events: [
                {
                  event_type: CONVERSATION_EVENTS.TURN_CANCELLED,
                  payload: { source_call_id: err.callId ?? activeCallId ?? null },
                },
              ],
              ackedSeqs: [msg.seq],
            });
            await finishDelegatedTask(rt);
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
                ...(shellPreview ? { shellPreview } : {}),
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
            ...(shellPreview ? { shellPreview } : {}),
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
        await resumeInterruptedWait(rt);
        return;
      }

      const content = parseConversationUserContent(msg.payload);
      let mentions;
      try { mentions = await admitMentions(msg.sender?.kind==="client"?msg.payload:null,content,rt,mentionResolvers); }
      catch (error) {
        await rt.commit({appendEntries:[rejectedMention(msg.seq,error)],ackedSeqs});
        return;
      }

      let admissionState = routed?.controlState ?? rt.state;
      const admissionEntries: DraftEntryInput[] = [];
      if (msg.sender?.kind === "client" && payload.kind === "user_msg") {
        try {
          let handled = false;
          for (const extension of rt.extensions) {
            const patch = await extension.hooks?.admitUserInput?.(msg, admissionState, rt);
            if (patch) {
              handled = true;
              admissionState = patch.state;
              admissionEntries.push(...(patch.entries ?? []));
            }
          }
          if (payload.plan !== undefined && !handled) throw new Error("Plan mode is not available in this Harness");
        } catch (error) {
          const message = error instanceof Error ? error.message : "Could not apply session input options";
          await rt.commit({ ackedSeqs, appendEntries: [{
            kind: "common.system_note", data: { kind: "common.system_note", reason: "error",
              detail: { code: "INPUT_OPTIONS_REJECTED", channelSeq: msg.seq, message } },
          }] });
          return;
        }
      }

      // Preemption: if a new user message or steer arrives while awaiting traps or user input, clean up first.
      const wasPreempted = traps.length > 0 || pendingInteraction !== null || Boolean(legacy?.wait) || rt.state.turnStatus === "waiting_for_actors";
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
        await discardStagedCompaction(rt);
        const activeEntries = await rt.readEntries({
          stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null,
        });
        const policy = await resolveProfileBudget(rt.resources, rt.state.modelProfile, options.compaction);
        await runCodingCompaction(rt, activeEntries, { policy, projection: conversationHistoryProjection(rt) });
        await rt.commit({ ackedSeqs: [msg.seq] });
        return;
      }

      const turnId = wasPreempted ? createTurnId() : (rt.state.activeTurnId ?? createTurnId());
      const preemptedState = wasPreempted
        ? { ...await reclaimTurnChildren(rt, rt.state.activeTurnId), shellWait: undefined,
            ...(admissionState !== rt.state ? { extensionState: admissionState.extensionState } : {}) }
        : admissionState;
      const preemptedTurn = wasPreempted && rt.state.activeTurnId
        ? turnTransition(preemptedState, rt.state.activeTurnId, "cancelled") : null;
      const transition = turnTransition(preemptedTurn?.controlState ?? admissionState, turnId, "streaming");
      const expectedTurnId =
        typeof payload.expectedTurnId === "string" && payload.expectedTurnId
          ? payload.expectedTurnId
          : undefined;

      // Reject invalid overrides in the same checkpoint that acknowledges the
      // input. A crash must not recover a streaming turn on the default model.
      if (delegationProfileError && delegatedTask) {
        const failed = turnTransition(transition.controlState, turnId, "failed");
        await rt.commit({
          controlState: { ...failed.controlState, delegatedTask, phase: "idle", activeTurnId: null,
            activeTurnSteps: 0, activeAssistantEntryId: null, pendingToolCalls: [],
            pendingTrap: null, pendingTraps: [], pendingInteraction: null },
          appendEntries: [...preemptionCleanup, ...(preemptedTurn ? [preemptedTurn.entry] : []), failed.entry, {
            kind: "common.system_note", data: { kind: "common.system_note", reason: "error",
              detail: { code: "INVALID_DELEGATED_MODEL_PROFILE", message: delegationProfileError, turnId } },
          }],
          events: [{ event_type: CONVERSATION_EVENTS.TURN_FAILED, payload: { turn_id: turnId, message: delegationProfileError } }],
          ackedSeqs: [msg.seq],
        });
        await finishDelegatedTask(rt);
        return;
      }

      // Fork only from the settled, pre-admission state. Do not replay steering,
      // attachments/mentions, approvals, or another Harness's opaque input options.
      const editForkCheckpoint = !options.adapter && msg.sender?.kind === "client" &&
        payload.kind === "user_msg" && msg.priority === "normal" && !wasPreempted &&
        payload.plan === undefined && !delegatedTask && !rt.state.activeTurnId &&
        rt.state.phase === "idle" && !rt.state.pendingToolCalls.length && !rt.state.pendingSubagentTriage &&
        !rt.state.pendingModelRequest && !rt.state.shellWait &&
        !rt.state.backgroundInteraction && !rt.state.deferredQuestionAnswer &&
        !rt.extensions.some(extension => extension.hooks?.hasIdleWork?.(rt.state)) &&
        !mentions.length && content.length === 1 && content[0]?.type === "text"
        ? rt.checkpointSeq : undefined;
      await rt.commit({
        controlState: {
          ...transition.controlState,
          ...(delegatedTask ? { delegatedTask } : {}),
          ...(msg.sender?.kind === "client" && payload.kind === "user_msg" ? { pendingSubagentTriage: false } : {}),
          ...(delegatedTask?.modelProfile ? { modelProfile: delegatedTask.modelProfile } : {}),
          ...(!delegatedTask && isLegacyDelegation(msg, payload) && msg.causation_ref?.startsWith(`${msg.sender.id}:`)
            ? { subagentInbox: { ...legacy, taskActorId: rt.actorId } }
            : wasPreempted && legacy?.wait ? { subagentInbox: { ...legacy, wait: undefined } } : {}),
          phase: "running",
          activeTurnId: turnId,
          activeTurnSteps: turnId === rt.state.activeTurnId ? rt.state.activeTurnSteps ?? 0 : 0,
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
          ...admissionEntries,
          ...(preemptedTurn ? [preemptedTurn.entry] : []),
          transition.entry,
          {
            kind: "conversation.user_msg",
            data: {
              kind: "conversation.user_msg",
              channelSeq: msg.seq,
              ...(options.adapter && msg.sender ? { senderKind: msg.sender.kind } : {}),
              content,
              ...(mentions.length?{mentions}:{}),
              ...(editForkCheckpoint !== undefined ? { editForkCheckpoint } : {}),
              turnId,
              ...(delegatedTask ? { delegationTaskId: delegatedTask.taskId } : {}),
              ...(msg.priority === "steer" ? { isSteer: true } : {}),
              ...(expectedTurnId ? { expectedTurnId } : {}),
            },
          },
        ],
        ackedSeqs,
        ...(routed?.events ? { events: routed.events } : {}),
      });

      await runCodingLoop(rt, false);
    },
  };
}
