import crypto from "node:crypto";
import { estimateRequestTokens } from "@duya/ai/catalog";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import { invokeModel, isCancelledError, type DraftEntryInput, type RuntimeHandle } from "../shared.js";
import type { JsonValue, StateEntryRecord } from "@duya-ai/protocol";
import type { CodingCompactionEntry, CodingControlState, CodingStateEntryData } from "../../protocol.js";
import { formatArtifactContent, writeToolArtifact } from "../tools/output-limit.js";
import { findCompactionRequest, modelAccessFingerprint, modelBinding, modelResponseEntry, persistModelRequest, requireModelRequestAccess, resumeModelRequest, type DurableModelRequest } from "./durable-request.js";
import { captureRequestContext } from "./request-stats.js";
import { findSafeBoundary, listSafeCutPositions, estimateEntryTokens } from "./boundary.js";
import { groundSnapshotSummary } from "./snapshot-grounding.js";
import { labelRecallSources, mergeRecallHints, parseRecallHints } from "./recall-hints.js";
import { carrySkillCatalogThroughDegradedCompaction } from "./skill-catalog-window.js";
import { renderToolResultText, shouldMaskToolResult } from "./observation-mask.js";
import { buildSharedPrefixCompactionRequest, type SharedCompactionPrefix } from "./prefix-binding.js";
import {
  estimateMessagesTokens,
  estimatePromptDensity,
  estimateTextTokens,
  findUsageBaseline,
  resolveContextBudget,
  type WorkingBudgetConfig,
} from "./budget.js";
import {
  asCompactionEntry,
  asRuntimeContextEntry,
  layoutActiveWindow,
  projectCodingMessages,
  renderSnapshotText,
  type CodingProjectionOptions,
} from "./projector.js";
import {
  buildDegradedSnapshot,
  buildSnapshotUserPrompt,
  chunkSegments,
  mergePinnedUserMessages,
  renderHistorySegments,
  SNAPSHOT_SYSTEM_PROMPT,
} from "./snapshot-template.js";

/**
 * Epoch layered snapshot policy. Thresholds are relative to the model's
 * working input budget after output and estimation headroom.
 */
export interface CodingCompactionPolicy extends WorkingBudgetConfig {
  /** Set false to disable automatic compaction (manual `/compact` still works). */
  enabled?: boolean;
  /** Precompute below the hard watermark when a known model window is available. */
  precompute?: boolean;
  /** Background summary trigger after a projected mask, as a share of the working input budget. Default 0.60. */
  precomputeTriggerRatio?: number;
  /** Hard watermark that forces L1/L2. Default 0.90. */
  hardTriggerRatio?: number;
  /** If L1 masking cannot bring the view below this ratio, escalate to an L2 snapshot. Default 0.80. */
  postMaskTargetRatio?: number;
  /** Provider prompt-cache TTL. Default 300_000 ms. */
  cacheTtlMs?: number;
  /** Once the cache has expired anyway, compact opportunistically above this ratio. Default 0.70. */
  opportunisticRatio?: number;
  /** Complete assistant steps always kept verbatim at the tail. Default 4. */
  keepRecentSteps?: number;
  /** Extend the verbatim tail to at least this share of the budget. Default 0.15. */
  minTailRatio?: number;
  /** ...but never beyond this share while extending. Default 0.35. */
  maxTailRatio?: number;
  /** Tool outputs smaller than this are not worth masking. Default 200 tokens. */
  minMaskTokens?: number;
  /** Max output tokens for one snapshot call. Default 4096. */
  summaryMaxTokens?: number;
  /** Max history tokens fed to one snapshot call; larger folds are chunked. Default 0.5. */
  summaryChunkRatio?: number;
  /** Budget for verbatim user messages carried in the snapshot. Default 4000 tokens. */
  pinnedUserMessageTokens?: number;
  /** Optional custom system prompt for the epoch compaction summarizer. */
  snapshotSystemPrompt?: string;
  /** Optional fallback model profile used once when the primary compaction attempt degrades. */
  fallbackModelProfile?: string;
  /** Attempt to reuse the main turn's prompt prefix for prompt-cache hits before falling back. Default true. */
  sharedPrefix?: boolean;
  /** @deprecated Character thresholds are replaced by token budgets; ignored by the planner. */
  maxWindowChars?: number;
  /** @deprecated Ignored by the planner; the safe-boundary search decides what can be folded. */
  minEntries?: number;
}

const DEFAULTS = {
  precomputeTriggerRatio: 0.60,
  hardTriggerRatio: 0.90,
  postMaskTargetRatio: 0.80,
  cacheTtlMs: 300_000,
  opportunisticRatio: 0.70,
  keepRecentSteps: 4,
  minTailRatio: 0.15,
  maxTailRatio: 0.35,
  minMaskTokens: 200,
  summaryMaxTokens: 4_096,
  summaryChunkRatio: 0.5,
  pinnedUserMessageTokens: 4_000,
} as const;

type ResolvedPolicy = Required<Omit<CodingCompactionPolicy, "maxWindowChars" | "minEntries" | "snapshotSystemPrompt" | "fallbackModelProfile" | keyof WorkingBudgetConfig>> & {
  budget: number;
  snapshotSystemPrompt?: string;
  fallbackModelProfile?: string;
  // cacheTtlMs comes from ModelContextLimits via WorkingBudgetConfig, so the
  // Omit above strips it; it is a policy input (not a budget input), so it is
  // resolved through explicitly and must stay required here.
  cacheTtlMs: number;
};

export function resolveCompactionPolicy(policy: CodingCompactionPolicy = {}): ResolvedPolicy {
  const context = resolveContextBudget(policy);
  const hardTriggerRatio = policy.hardTriggerRatio ?? DEFAULTS.hardTriggerRatio;
  const requestedPrecompute = policy.precomputeTriggerRatio;
  const precomputeTriggerRatio = requestedPrecompute !== undefined && Number.isFinite(requestedPrecompute) &&
    requestedPrecompute > 0 && requestedPrecompute < 1 ? requestedPrecompute : DEFAULTS.precomputeTriggerRatio;
  return {
    enabled: policy.enabled ?? true,
    precompute: policy.precompute ?? true,
    precomputeTriggerRatio: Math.min(precomputeTriggerRatio, hardTriggerRatio),
    hardTriggerRatio,
    postMaskTargetRatio: policy.postMaskTargetRatio ?? DEFAULTS.postMaskTargetRatio,
    cacheTtlMs: policy.cacheTtlMs ?? DEFAULTS.cacheTtlMs,
    opportunisticRatio: policy.opportunisticRatio ?? DEFAULTS.opportunisticRatio,
    keepRecentSteps: policy.keepRecentSteps ?? DEFAULTS.keepRecentSteps,
    minTailRatio: policy.minTailRatio ?? DEFAULTS.minTailRatio,
    maxTailRatio: policy.maxTailRatio ?? DEFAULTS.maxTailRatio,
    minMaskTokens: policy.minMaskTokens ?? DEFAULTS.minMaskTokens,
    summaryMaxTokens: Math.min(policy.summaryMaxTokens ?? DEFAULTS.summaryMaxTokens, context.outputReserve),
    summaryChunkRatio: policy.summaryChunkRatio ?? DEFAULTS.summaryChunkRatio,
    pinnedUserMessageTokens: policy.pinnedUserMessageTokens ?? DEFAULTS.pinnedUserMessageTokens,
    sharedPrefix: policy.sharedPrefix ?? true,
    ...(policy.snapshotSystemPrompt?.trim() ? { snapshotSystemPrompt: policy.snapshotSystemPrompt.trim() } : {}),
    ...(policy.fallbackModelProfile?.trim() ? { fallbackModelProfile: policy.fallbackModelProfile.trim() } : {}),
    budget: context.budget,
  };
}

export type ViewProjectionOptions = Omit<CodingProjectionOptions, "maskBeforeEntryId" | "historyOnly">;

export interface EstimateViewTokensInput {
  readonly entries: ReadonlyArray<StateEntryRecord>;
  /** Estimated tokens of the system prefix + tool schemas, which are not in `entries`. */
  readonly fixedTokens: number;
  readonly maskBeforeEntryId?: string | null;
  readonly density?: number;
  readonly projection?: ViewProjectionOptions;
  /** When set, provider-reported usage after this rewrite point is used as a floor. */
  readonly usage?: { readonly lastViewRewriteEntryId?: string | null; readonly modelProfile?: string };
}

/**
 * Prompt-size estimate for the next model call. Character heuristics miss
 * extension prefixes and tokenizer density, so real usage from the latest
 * assistant turn (if it describes the current view) acts as a floor.
 */
export function estimateViewTokens(input: EstimateViewTokensInput): number {
  const messages = projectCodingMessages(input.entries, {
    ...input.projection,
    maskBeforeEntryId: input.maskBeforeEntryId ?? null,
  });
  const density = input.density ?? estimatePromptDensity(input.entries, input.usage?.modelProfile);
  const heuristic = Math.ceil((input.fixedTokens + estimateMessagesTokens(messages)) * density);
  if (!input.usage) return heuristic;

  const baseline = findUsageBaseline(input.entries, input.usage.lastViewRewriteEntryId, input.usage.modelProfile);
  if (!baseline) return heuristic;
  const { conversationIndices } = layoutActiveWindow(input.entries);
  if (!conversationIndices.includes(baseline.entryIndex)) return heuristic;
  let measured = baseline.tokens;
  for (const i of conversationIndices) {
    if (i > baseline.entryIndex) measured += Math.ceil(estimateEntryTokens(input.entries[i]!) * density);
  }
  return Math.max(heuristic, measured);
}

export type CodingCompactionDecision =
  | {
      readonly action: "none";
      readonly reason: "below_watermark" | "disabled" | "no_safe_boundary";
      readonly viewTokens: number;
      readonly budget: number;
    }
  | {
      readonly action: "mask";
      readonly maskBeforeEntryId: string;
      readonly viewTokens: number;
      readonly projectedTokens: number;
      readonly budget: number;
    }
  | {
      readonly action: "fold";
      readonly cutIndex: number;
      readonly tailStartEntryId: string;
      readonly maskBeforeEntryId: string;
      readonly viewTokens: number;
      readonly projectedTokens: number;
      readonly budget: number;
    };

export interface PlanCodingCompactionInput {
  readonly entries: ReadonlyArray<StateEntryRecord>;
  readonly state: Pick<
    CodingControlState,
    "observationMaskBeforeEntryId" | "lastModelCallAtMs" | "lastViewRewriteEntryId"
  >;
  readonly nowMs: number;
  readonly fixedTokens: number;
  readonly policy?: CodingCompactionPolicy;
  readonly projection?: ViewProjectionOptions;
  readonly modelProfile?: string;
}

/**
 * Pure decision function run before every model call:
 * - A: below the hard watermark (and no expired cache to exploit) → strictly append-only;
 * - B: advance the L1 observation-mask watermark (reversible, no model call);
 * - C: if masking cannot reach the post-mask target, fold into a new L2 epoch.
 */
export function planCodingCompaction(input: PlanCodingCompactionInput): CodingCompactionDecision {
  const policy = resolveCompactionPolicy(input.policy);
  const budget = policy.budget;
  const projection: ViewProjectionOptions = { minMaskTokens: policy.minMaskTokens, ...input.projection };
  const currentMask = input.state.observationMaskBeforeEntryId ?? null;
  const viewTokens = estimateViewTokens({
    entries: input.entries,
    fixedTokens: input.fixedTokens,
    maskBeforeEntryId: currentMask,
    projection,
    usage: { lastViewRewriteEntryId: input.state.lastViewRewriteEntryId ?? null, modelProfile: input.modelProfile },
  });
  if (!policy.enabled) return { action: "none", reason: "disabled", viewTokens, budget };

  const ratio = viewTokens / budget;
  const lastCall = input.state.lastModelCallAtMs;
  const cacheExpired = typeof lastCall === "number" && input.nowMs - lastCall > policy.cacheTtlMs;
  if (ratio < policy.hardTriggerRatio && !(cacheExpired && ratio >= policy.opportunisticRatio)) {
    return { action: "none", reason: "below_watermark", viewTokens, budget };
  }

  const { conversationIndices } = layoutActiveWindow(input.entries);
  let cutPos = findSafeBoundary(input.entries, conversationIndices, {
    keepRecentSteps: policy.keepRecentSteps,
    minTailTokens: Math.floor(budget * policy.minTailRatio),
    maxTailTokens: Math.floor(budget * policy.maxTailRatio),
  });
  if (cutPos <= 0 && ratio >= policy.hardTriggerRatio) {
    cutPos = findSafeBoundary(input.entries, conversationIndices, { keepRecentSteps: 1 });
  }
  if (cutPos <= 0) return { action: "none", reason: "no_safe_boundary", viewTokens, budget };

  const cutIndex = conversationIndices[cutPos]!;
  // The watermark only moves forward: un-masking would rewrite an already-cached prefix for no gain.
  const currentMaskIdx = currentMask ? input.entries.findIndex((e) => e.entry_id === currentMask) : -1;
  const maskIndex = Math.max(cutIndex, currentMaskIdx);
  const maskBeforeEntryId = input.entries[maskIndex]!.entry_id;
  const projectedTokens = estimateViewTokens({
    entries: input.entries,
    fixedTokens: input.fixedTokens,
    maskBeforeEntryId,
    projection,
    density: estimatePromptDensity(input.entries, input.modelProfile),
  });

  if (maskBeforeEntryId !== currentMask && projectedTokens / budget < policy.postMaskTargetRatio) {
    return { action: "mask", maskBeforeEntryId, viewTokens, projectedTokens, budget };
  }
  return {
    action: "fold",
    cutIndex,
    tailStartEntryId: input.entries[cutIndex]!.entry_id,
    maskBeforeEntryId,
    viewTokens,
    projectedTokens,
    budget,
  };
}

export interface ApplyObservationMaskOptions {
  readonly projection?: ViewProjectionOptions;
  readonly minMaskTokens?: number;
  /** Artifact root used for non-rerunnable outputs that L0.5 did not already offload. */
  readonly artifactDir?: string;
}

/**
 * L1: advances the mask watermark. Before masking, outputs of side-effecting tools
 * (bash, MCP) that were never offloaded are saved, because unlike `read`/`grep` they
 * cannot be re-run to recover the observation.
 */
async function persistMaskedObservations(
  rt: RuntimeHandle<CodingControlState>,
  entries: ReadonlyArray<StateEntryRecord>,
  toIdx: number,
  options: ApplyObservationMaskOptions,
): Promise<boolean> {
  const artifactDir = options.artifactDir ?? options.projection?.artifactDir;
  const readOnly = options.projection?.readOnlyTools ?? new Set(["read", "grep", "glob"]);
  const minMask = options.minMaskTokens ?? options.projection?.minMaskTokens ?? DEFAULTS.minMaskTokens;
  const prev = rt.state.observationMaskBeforeEntryId;
  const fromIdx = prev ? Math.max(0, entries.findIndex((e) => e.entry_id === prev)) : 0;
  if (artifactDir && toIdx > 0) {
    for (let i = fromIdx; i < toIdx; i++) {
      const data = entries[i]?.data as CodingStateEntryData | null;
      if (data?.kind !== "conversation.tool_result") continue;
      if (data.offloadedPath || readOnly.has(data.toolName)) continue;
      if (!shouldMaskToolResult(renderToolResultText(data), minMask)) continue;
      if (!await writeToolArtifact(rt, artifactDir, data.toolCallId, formatArtifactContent(data.output, data.error))) return false;
    }
  }
  return true;
}

export async function applyObservationMask(
  rt: RuntimeHandle<CodingControlState>,
  entries: ReadonlyArray<StateEntryRecord>,
  maskBeforeEntryId: string,
  options: ApplyObservationMaskOptions = {},
): Promise<boolean> {
  if (!await persistMaskedObservations(rt, entries, entries.findIndex(e => e.entry_id === maskBeforeEntryId), options)) return false;
  await rt.commit({
    controlState: {
      ...rt.state,
      observationMaskBeforeEntryId: maskBeforeEntryId,
      lastViewRewriteEntryId: rt.headEntryId ?? null,
    },
    events: [{ event_type: "coding.observations_masked", payload: {} }],
  });
  return true;
}

/** Pressure fallback when a safe fold cannot afford its own snapshot. No model call. */
export async function maskOversizedObservations(
  rt: RuntimeHandle<CodingControlState>,
  view: Pick<PlanCodingCompactionInput, "entries" | "fixedTokens" | "policy" | "projection" | "modelProfile">,
): Promise<boolean> {
  if (!view.entries.length) return false;
  const entryId = `e_${crypto.randomUUID()}`;
  const marker: StateEntryRecord = { actor_id: rt.actorId, entry_id: entryId, parent_id: rt.headEntryId ?? null,
    entry_seq: 0, kind: "common.system_note", data: { kind: "common.system_note", reason: "context_masked" }, created_at_ms: 0 };
  const density = estimatePromptDensity(view.entries, view.modelProfile);
  const projected = estimateViewTokens({ ...view, entries: [...view.entries, marker], density, maskBeforeEntryId: entryId });
  if (projected > compactionInstallTarget(view.policy) ||
      projected >= estimateViewTokens({ ...view, density, maskBeforeEntryId: rt.state.observationMaskBeforeEntryId })) return false;
  if (!await persistMaskedObservations(rt, view.entries, view.entries.length, { projection: view.projection })) return false;
  await rt.commit({ expectedHeadId: rt.headEntryId,
    appendEntries: [{ entryId, kind: marker.kind, data: marker.data as JsonValue }],
    controlState: { ...rt.state, observationMaskBeforeEntryId: entryId, lastViewRewriteEntryId: entryId },
    events: [{ event_type: "coding.observations_masked", payload: { projected_input_tokens: projected } }],
  });
  return true;
}

export interface RunEpochCompactionOptions {
  /** Window index of the first tail entry kept verbatim; omit to fold everything (manual `/compact`). */
  readonly cutIndex?: number;
  readonly policy?: CodingCompactionPolicy;
  readonly projection?: ViewProjectionOptions;
  readonly reason?: "auto" | "manual";
  readonly blockingStartedAt?: number;
  /** Fixed request cost and tokenizer density for admission before installation. */
  readonly fit?: CompactionFitOptions;
  readonly maskRetained?: boolean;
  readonly summaryTokenLimit?: number;
  /** Optional fallback model profile used once when the primary compaction attempt degrades. */
  readonly fallbackModelProfile?: string;
  /** Main turn prefix for cache-reusing shared-prefix compaction. */
  readonly sharedPrefix?: SharedCompactionPrefix;
}

export interface CompactionFitOptions {
  readonly fixedTokens: number;
  readonly density: number;
  readonly currentMask?: string | null;
}

function extractText(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n")
    .trim();
}


// Preparation freezes the source range and model; installing is a separate foreground decision.
interface EpochPreparation {
  folded: ReadonlyArray<StateEntryRecord>;
  segments: ReturnType<typeof renderHistorySegments>;
  projection?: CodingProjectionOptions;
  previous: CodingCompactionEntry | null;
  previousActorId?: string;
  tailStartEntryId: string | null;
  lastFoldedId: string;
  pinnedUserMessages: string[];
  epoch: number;
  profile: string;
  fallbackModelProfile?: string;
  policy: ResolvedPolicy;
  summaryInputLimit: number;
  sharedPrefix?: SharedCompactionPrefix;
}

export function prepareEpochCompaction(
  state: Pick<CodingControlState, "compactionEpoch" | "modelProfile">,
  entries: ReadonlyArray<StateEntryRecord>,
  options: RunEpochCompactionOptions = {},
): EpochPreparation | null {
  const resolved = resolveCompactionPolicy(options.policy);
  const policy = options.summaryTokenLimit === undefined ? resolved
    : { ...resolved, summaryMaxTokens: Math.min(resolved.summaryMaxTokens, options.summaryTokenLimit) };
  const { snapshotIndex, conversationIndices } = layoutActiveWindow(entries);
  const cutIndex = options.cutIndex;
  const foldIndices = cutIndex === undefined ? conversationIndices : conversationIndices.filter(i => i < cutIndex);
  if (!foldIndices.length) return null;
  const folded = foldIndices.map(i => entries[i]!);
  const previous = snapshotIndex >= 0 ? asCompactionEntry(entries[snapshotIndex]!.data) : null;
  const segments = renderHistorySegments(projectCodingMessages(folded, { ...options.projection, historyOnly: true }));
  if (!segments.length && !previous) return null;
  // The summary request has its own input envelope: no main system/tools,
  // and no need to inherit a Coding Agent working-window cap.
  const summaryWindow = resolveContextBudget(options.policy);
  const summaryInputLimit = Math.floor((summaryWindow.window - summaryWindow.safetyTokens - policy.summaryMaxTokens) /
    (options.fit?.density ?? 1));
  const fallbackModelProfile = options.fallbackModelProfile?.trim() || policy.fallbackModelProfile;
  return { folded, segments, previous, policy, summaryInputLimit, projection: options.projection,
    previousActorId: entries[snapshotIndex]?.actor_id, epoch: (state.compactionEpoch ?? 0) + 1, profile: state.modelProfile,
    ...(fallbackModelProfile ? { fallbackModelProfile } : {}),
    tailStartEntryId: cutIndex === undefined ? null : (entries[cutIndex]?.entry_id ?? null),
    lastFoldedId: folded[folded.length - 1]!.entry_id,
    pinnedUserMessages: mergePinnedUserMessages(previous?.pinnedUserMessages ?? [], folded, policy.pinnedUserMessageTokens),
    ...(options.sharedPrefix ? { sharedPrefix: options.sharedPrefix } : {}) };
}

export function estimateInstalledCompaction(
  entries: readonly StateEntryRecord[],
  data: CodingCompactionEntry,
  options: Pick<RunEpochCompactionOptions, "fit" | "projection" | "maskRetained">,
): number {
  const previewId = "coding-compaction-preview";
  const preview = [...entries, {
    actor_id: "", entry_id: previewId, entry_seq: 0, parent_id: null, created_at_ms: 0,
    kind: "conversation.compaction", data: data as unknown as StateEntryRecord["data"],
  }];
  // If the fold consumes the last runtime delta, admission writes its current
  // value into the new epoch. Include that in the exact projected size.
  const latestNotice = [...entries].reverse().find(e => asRuntimeContextEntry(e) !== null);
  if (latestNotice && asRuntimeContextEntry(latestNotice)?.notices.length &&
      !layoutActiveWindow(preview).conversationIndices.some(i => preview[i]?.entry_id === latestNotice.entry_id)) {
    preview.push({ ...latestNotice, entry_id: "coding-compaction-preview-context" });
  }
  return estimateViewTokens({
    entries: preview, fixedTokens: options.fit?.fixedTokens ?? 0,
    density: options.fit?.density ?? 1,
    maskBeforeEntryId: options.maskRetained ? previewId : options.fit?.currentMask,
    projection: options.projection,
  });
}

export function compactionInstallTarget(policy: CodingCompactionPolicy | undefined): number {
  const p = resolveCompactionPolicy(policy);
  return Math.floor(p.budget * Math.min(p.postMaskTargetRatio, p.hardTriggerRatio));
}

/**
 * Four recent steps are a preference, not a reservation that can consume the whole request.
 * Reserve the summary, retain the longest safe tail that fits, and only then shrink retained observations.
 */
export function chooseCompactionFit(
  state: CodingControlState,
  entries: readonly StateEntryRecord[],
  options: RunEpochCompactionOptions,
): RunEpochCompactionOptions | null {
  if (!options.fit || options.cutIndex === undefined) return options;
  const preferred = options.cutIndex;
  const policy = resolveCompactionPolicy(options.policy);
  const target = compactionInstallTarget(options.policy);
  const maxSummary = Math.max(1, Math.min(policy.summaryMaxTokens, Math.floor(policy.budget * 0.08)));
  const minSummary = Math.min(maxSummary, 512);
  const { conversationIndices } = layoutActiveWindow(entries);
  const cuts = listSafeCutPositions(entries, conversationIndices).map(pos => conversationIndices[pos]!)
    .filter(index => index >= preferred);
  // Bound whole-view assembly even on very long conversations. Always
  // include the preferred and newest protocol-safe cuts.
  const candidates = cuts.length > 12
    ? Array.from({ length: 12 }, (_, i) => cuts[Math.floor(i * (cuts.length - 1) / 11)]!)
    : cuts;
  // Fall back to progressively shorter safe tails, then bounded excerpts for oversized retained tool results.
  for (const maskRetained of [false, true]) {
    for (const cutIndex of candidates) {
      const next = { ...options, cutIndex, maskRetained };
      const prepared = prepareEpochCompaction(state, entries, next);
      if (!prepared) continue;
      const shell: CodingCompactionEntry = {
        kind: "conversation.compaction", summary: "", compactedUpToEntryId: prepared.lastFoldedId,
        tailStartEntryId: prepared.tailStartEntryId, epoch: prepared.epoch, pinnedUserMessages: prepared.pinnedUserMessages,
      };
      const room = Math.floor((target - estimateInstalledCompaction(entries, shell, next)) /
        options.fit.density);
      if (room >= minSummary) return { ...next, summaryTokenLimit: Math.min(room, maxSummary) };
    }
  }
  return null;
}

const CONTENT_POLICY_ERROR_RE =
  /content[_\s-]?(?:policy|filter|moderation|safety)|safety[_\s-]?(?:system|filter|block|violation)|policy[_\s-]?violation|unsafe[_\s-]?content/i;

function isContentPolicyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { code?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code : "";
  const message = typeof obj.message === "string" ? obj.message : "";
  return CONTENT_POLICY_ERROR_RE.test(code) || CONTENT_POLICY_ERROR_RE.test(message);
}

export async function generateEpochCompaction(
  rt: RuntimeHandle<CodingControlState>, prepared: EpochPreparation,
  signal?: AbortSignal,
  onUsage?: (tokens: number) => void,
  staged?: { admitted(record: DurableModelRequest): void; responded(entry: DraftEntryInput): void },
): Promise<CodingCompactionEntry | null> {
  const { folded, previous, policy, lastFoldedId, tailStartEntryId, epoch, profile, fallbackModelProfile, summaryInputLimit } = prepared;
  const recallEnabled = prepared.projection?.archivedHistoryEnabled === true;
  const labels = recallEnabled ? labelRecallSources(folded, rt.actorId, prepared.projection?.archiveRecallSource) : new Map<string, number>();
  const recallSources = new Map([...labels].map(([entryId, label]) => [label, entryId]));
  const segments = labels.size ? renderHistorySegments(projectCodingMessages(folded, {
    ...prepared.projection, historyOnly: true, snapshotLabels: labels,
  })) : prepared.segments;
  const previousSummary = previous?.summary ?? "";
  const snapshotSystemPrompt = policy.snapshotSystemPrompt?.trim() || SNAPSHOT_SYSTEM_PROMPT;
  const chunkRoom = Math.min(
    Math.floor(summaryInputLimit * policy.summaryChunkRatio),
    summaryInputLimit - estimateTextTokens(snapshotSystemPrompt) -
      estimateTextTokens(buildSnapshotUserPrompt(previousSummary, "")) - 32,
  );
  const chunks = segments.length > 0 && chunkRoom >= 64
    ? chunkSegments(segments, chunkRoom) : [];

  // Speculation must not append to the Actor head while foreground tools or
  // input are committing. Multi-request folds stay in the foreground.
  if (staged && chunks.length !== 1) return null;

  const runAttempt = async (attemptProfile: string, slotSuffix: string) => {
    let summary = previousSummary;
    let recallHints: NonNullable<CodingCompactionEntry["recallHints"]> = [];
    let degradedReason: string | null = segments.length > 0 && chunks.length === 0
      ? "insufficient snapshot input budget" : null;
    let contentPolicyBlocked = false;
    let budgetBlocked = degradedReason !== null;

    for (let index = 0; index < chunks.length; index++) {
      const request: ModelCompleteRequest = {
        system: [{ text: snapshotSystemPrompt }],
        messages: [{
          role: "user",
          content: [{
            type: "text",
            text: buildSnapshotUserPrompt(summary, chunks[index]!, { index, total: chunks.length }),
          }],
        }],
        maxTokens: policy.summaryMaxTokens,
      };
      const invokeCandidate = async (candidate: ModelCompleteRequest, extraSuffix = "") => {
        const profileBinding = await modelBinding(rt, attemptProfile);
        const accessFingerprint = await modelAccessFingerprint(rt);
        const slot = signal ? undefined : `compact:${epoch}:${attemptProfile}:${lastFoldedId}:${index}${extraSuffix}`;
        const saved = slot ? findCompactionRequest(rt, slot) : undefined;
        const preparedReq = saved
          ? { record: saved, request: resumeModelRequest(rt, saved, accessFingerprint, profileBinding) }
          : await persistModelRequest(rt, candidate, {
            profile: attemptProfile, accessFingerprint, modelBinding: profileBinding, slot, stream: false,
            purpose: signal ? "staged_compaction" : "compaction",
            sourceEntries: folded.map(entry => entry.entry_id),
            estimates: captureRequestContext(candidate, resolveContextBudget(), estimateRequestTokens(candidate),
              candidate.maxTokens, () => false),
          });
        requireModelRequestAccess(preparedReq.record, await modelAccessFingerprint(rt), await modelBinding(rt, preparedReq.record.profile));
        staged?.admitted(preparedReq.record);
        const { callId, response } = await invokeModel(
          rt, preparedReq.record.profile, preparedReq.request, {
            idempotencyKey: preparedReq.record.idempotencyKey,
            requireReconciliation: true,
            ...(signal ? { signal, timeoutMs: 18_000, maxAttempts: 1 } : {}),
            stream: false,
            emitDeltas: false,
          },
        );
        const entry = modelResponseEntry(preparedReq.record, callId, response);
        if (staged) staged.responded(entry);
        else if (!rt.entries.some(item => item.kind === entry.kind &&
          (item.data as { requestId?: string } | null)?.requestId === preparedReq.record.requestId)) {
          await rt.commit({ appendEntries: [entry] });
        }
        const usage = response.usage;
        if (usage) onUsage?.((usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) +
          (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0));
        return response;
      };

      let response: Awaited<ReturnType<typeof invokeCandidate>> | undefined;
      if (slotSuffix === "" && policy.sharedPrefix && prepared.sharedPrefix && chunks.length === 1) {
        const controlPrompt = [
          snapshotSystemPrompt,
          "Do NOT call any tools. Produce only the structured snapshot summary text for the conversation above.",
          buildSnapshotUserPrompt(summary, chunks[index]!, { index: 0, total: 1 }),
        ].join("\n\n");
        const sharedRequest = buildSharedPrefixCompactionRequest(
          prepared.sharedPrefix,
          controlPrompt,
          policy.summaryMaxTokens,
        );
        if (estimateRequestTokens(sharedRequest) <= summaryInputLimit) {
          try {
            const sharedResponse = await invokeCandidate(sharedRequest, ":sp");
            const sharedText = extractText(sharedResponse.content);
            if (
              sharedText &&
              sharedResponse.stopReason !== "tool_use" &&
              sharedResponse.stopReason !== "max_tokens"
            ) {
              response = sharedResponse;
            }
          } catch (err) {
            if (isCancelledError(err)) throw err;
            // Fall back to the isolated request below on any shared-prefix failure.
          }
        }
      }

      if (!response && estimateRequestTokens(request) > summaryInputLimit) {
        degradedReason = "snapshot input budget exceeded";
        budgetBlocked = true;
        break;
      }
      try {
        response ??= await invokeCandidate(request, slotSuffix);
        const text = extractText(response.content);
        if (!text || response.stopReason === "max_tokens" || response.stopReason === "tool_use") {
          degradedReason = !text ? "empty summary" : `incomplete summary (${response.stopReason})`;
          break;
        }
        const parsed = parseRecallHints(text, recallSources);
        if (!parsed.summary) { degradedReason = "empty summary after recall extraction"; break; }
        recallHints = mergeRecallHints(recallHints, parsed.hints);
        summary = groundSnapshotSummary(parsed.summary, { sourceSegments: segments,
          previousSummary: previous?.groundedPaths ? previousSummary : undefined });
      } catch (err) {
        if (isCancelledError(err)) throw err;
        contentPolicyBlocked = isContentPolicyError(err);
        degradedReason = err instanceof Error ? err.message.slice(0, 160) : "summarizer failed";
        break;
      }
    }

    return { summary, recallHints, degradedReason, contentPolicyBlocked, budgetBlocked };
  };

  let outcome = await runAttempt(profile, "");
  if (
    outcome.degradedReason !== null &&
    !outcome.contentPolicyBlocked &&
    !outcome.budgetBlocked &&
    !signal?.aborted &&
    fallbackModelProfile &&
    fallbackModelProfile !== profile
  ) {
    // Retry once on the configured fallback profile; avoid re-running after policy or budget errors.
    const fallbackOutcome = await runAttempt(fallbackModelProfile, ":fb");
    if (fallbackOutcome.degradedReason === null) {
      outcome = fallbackOutcome;
    }
  }

  const { summary, recallHints, degradedReason } = outcome;
  const degraded = degradedReason !== null;
  if (signal && (signal.aborted || degraded)) return null;
  return {
    kind: "conversation.compaction",
    summary: degraded ? groundSnapshotSummary(buildDegradedSnapshot(previousSummary, folded, degradedReason!), {
      sourceSegments: segments, previousSummary: previous?.groundedPaths ? previousSummary : undefined,
    }) : summary,
    groundedPaths: true,
    compactedUpToEntryId: lastFoldedId,
    format: degraded ? "degraded/v1" : "structured/v1",
    epoch,
    tailStartEntryId,
    pinnedUserMessages: prepared.pinnedUserMessages,
    ...(degraded ? { degraded: true } : recallEnabled ? {
      recallHints: mergeRecallHints(prepared.previousActorId === rt.actorId ? previous?.recallHints ?? [] : [], recallHints),
    } : {}),
  };
}

/** One commit changes the effective history and its epoch, never during generation. */
export async function installEpochCompaction(
  rt: RuntimeHandle<CodingControlState>, data: CodingCompactionEntry,
  options: Pick<RunEpochCompactionOptions, "maskRetained" | "projection" | "fit" | "policy"> & { entries?: readonly StateEntryRecord[] } = {},
): Promise<string | null> {
  if (options.maskRetained && options.entries) {
    const kept = data.tailStartEntryId ? options.entries.findIndex(e => e.entry_id === data.tailStartEntryId) : -1;
    if (kept >= 0 && !await persistMaskedObservations(rt, options.entries.slice(kept), options.entries.length - kept,
      { projection: options.projection })) return null;
  }
  const entryId = `e_${crypto.randomUUID()}`;
  const anchor = data.tailStartEntryId ?? entryId;
  const retainedCatalog = data.degraded && options.entries
    ? carrySkillCatalogThroughDegradedCompaction(options.entries, rt.state.compactionAnchorId ?? rt.baseEntryId ?? null, anchor)
    : undefined;
  await rt.commit({
    expectedHeadId: rt.headEntryId,
    controlState: {
      ...rt.state,
      stagedCompaction: undefined,
      compactionAnchorId: anchor,
      compactionEpoch: data.epoch,
      observationMaskBeforeEntryId: options.maskRetained ? entryId : options.fit?.currentMask ?? null,
      lastViewRewriteEntryId: entryId,
    },
    appendEntries: [{ entryId, kind: "conversation.compaction", data }, ...(retainedCatalog ? [retainedCatalog] : [])],
    events: [{ event_type: "coding.compaction_installed", payload: {
      delivery: data.delivery ?? "synchronous", blocking_ms: data.blockingMs ?? 0,
      ...(options.fit && options.entries ? { projected_input_tokens: estimateInstalledCompaction(options.entries, data, options),
        target_input_tokens: compactionInstallTarget(options.policy),
        masked_retained: options.maskRetained === true } : {}),
      staged_tokens: data.delivery === "staged_ready" || data.delivery === "staged_join"
        ? rt.state.stagedCompaction?.generatedTokens ?? 0 : 0,
    } }],
  });

  return entryId;
}

/** Synchronous fallback retains degraded summaries on ordinary provider errors. */
export async function runEpochCompaction(
  rt: RuntimeHandle<CodingControlState>,
  entries: ReadonlyArray<StateEntryRecord>,
  options: RunEpochCompactionOptions = {},
): Promise<string | null> {
  const prepared = prepareEpochCompaction(rt.state, entries, options);
  if (!prepared) return null;
  await rt.emit({
    topic: "agent.progress",
    payload: { phase: "compacting", entryCount: prepared.folded.length, reason: options.reason ?? "auto" },
  });
  const started = options.blockingStartedAt ?? performance.now();
  const data = await generateEpochCompaction(rt, prepared);
  if (!data) return null;
  if (options.fit && estimateInstalledCompaction(entries, data, options) > compactionInstallTarget(options.policy)) {
    // Keep the old view rather than installing a snapshot that would immediately trigger again.
    await rt.emit({ topic: "agent.progress", payload: { phase: "compaction_rejected", reason: "installed_view_above_target" } });
    return null;
  }
  return installEpochCompaction(rt, { ...data, delivery: "synchronous", blockingMs: Math.round(performance.now() - started) }, { ...options, entries });
}

/** Manual `/compact`: folds the entire active window into a new epoch. */
export async function runCodingCompaction(
  rt: RuntimeHandle<CodingControlState>,
  entries: ReadonlyArray<StateEntryRecord>,
  options: Omit<RunEpochCompactionOptions, "cutIndex" | "reason"> = {},
): Promise<string | null> {
  const sample = [...entries].reverse().find(entry => entry.kind === "conversation.assistant_turn" &&
    (entry.data as CodingStateEntryData | null)?.kind === "conversation.assistant_turn" &&
    (entry.data as { modelProfile?: string }).modelProfile === rt.state.modelProfile)?.data as
    { codingContext?: { system: number; tools: number; mcpTools: number } } | undefined;
  const measured = sample?.codingContext;
  const fit = options.fit ?? (measured ? { fixedTokens: measured.system + measured.tools + measured.mcpTools,
    density: estimatePromptDensity(entries, rt.state.modelProfile) } : undefined);
  const limit = resolveCompactionPolicy(options.policy);
  return runEpochCompaction(rt, entries, { ...options, fit, reason: "manual",
    summaryTokenLimit: options.summaryTokenLimit ?? Math.max(1, Math.min(limit.summaryMaxTokens, Math.floor(limit.budget * 0.08))) });
}

/** @deprecated Kept for API compatibility; the actor uses `planCodingCompaction`. */
export function estimateEntriesChars(entries: ReadonlyArray<StateEntryRecord>): number {
  let total = 0;
  for (const e of entries) {
    try {
      total += JSON.stringify(e.data).length;
    } catch {
      total += 64;
    }
  }
  return total;
}

/** @deprecated Kept for API compatibility; the actor uses `planCodingCompaction`. */
export function shouldCompactCodingWindow(
  entries: ReadonlyArray<StateEntryRecord>,
  policy: CodingCompactionPolicy = {},
): boolean {
  const minEntries = policy.minEntries ?? 16;
  const maxChars = policy.maxWindowChars ?? 180_000;
  if (entries.length < minEntries) return false;
  return estimateEntriesChars(entries) > maxChars;
}

export { renderSnapshotText };
