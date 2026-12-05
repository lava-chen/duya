import crypto from "node:crypto";
import { estimateRequestTokens } from "@duya/ai/catalog";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import { invokeModel, isCancelledError, type RuntimeHandle } from "../shared.js";
import type { StateEntryRecord } from "@duya/protocol";
import type { CodingCompactionEntry, CodingControlState, CodingStateEntryData } from "../../protocol.js";
import { formatArtifactContent, writeToolArtifact } from "../tools/output-limit.js";
import { findSafeBoundary, estimateEntryTokens } from "./boundary.js";
import { renderToolResultText, shouldMaskToolResult } from "./observation-mask.js";
import {
  estimateMessagesTokens,
  estimateTextTokens,
  findUsageBaseline,
  resolveContextBudget,
  type WorkingBudgetConfig,
} from "./budget.js";
import {
  asCompactionEntry,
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
  /** @deprecated Character thresholds are replaced by token budgets; ignored by the planner. */
  maxWindowChars?: number;
  /** @deprecated Ignored by the planner; the safe-boundary search decides what can be folded. */
  minEntries?: number;
}

const DEFAULTS = {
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

type ResolvedPolicy = Required<Omit<CodingCompactionPolicy, "maxWindowChars" | "minEntries" | keyof WorkingBudgetConfig>> & {
  budget: number;
};

export function resolveCompactionPolicy(policy: CodingCompactionPolicy = {}): ResolvedPolicy {
  const context = resolveContextBudget(policy);
  return {
    enabled: policy.enabled ?? true,
    precompute: policy.precompute ?? true,
    hardTriggerRatio: policy.hardTriggerRatio ?? DEFAULTS.hardTriggerRatio,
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
    budget: context.budget,
  };
}

export type ViewProjectionOptions = Omit<CodingProjectionOptions, "maskBeforeEntryId" | "historyOnly">;

export interface EstimateViewTokensInput {
  readonly entries: ReadonlyArray<StateEntryRecord>;
  /** Estimated tokens of the system prefix + tool schemas, which are not in `entries`. */
  readonly fixedTokens: number;
  readonly maskBeforeEntryId?: string | null;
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
  const heuristic = input.fixedTokens + estimateMessagesTokens(messages);
  if (!input.usage) return heuristic;

  const baseline = findUsageBaseline(input.entries, input.usage.lastViewRewriteEntryId, input.usage.modelProfile);
  if (!baseline) return heuristic;
  const { conversationIndices } = layoutActiveWindow(input.entries);
  if (!conversationIndices.includes(baseline.entryIndex)) return heuristic;
  let measured = baseline.tokens;
  for (const i of conversationIndices) {
    if (i > baseline.entryIndex) measured += estimateEntryTokens(input.entries[i]!);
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
  const cutPos = findSafeBoundary(input.entries, conversationIndices, {
    keepRecentSteps: policy.keepRecentSteps,
    minTailTokens: Math.floor(budget * policy.minTailRatio),
    maxTailTokens: Math.floor(budget * policy.maxTailRatio),
  });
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
  });

  if (projectedTokens / budget < policy.postMaskTargetRatio) {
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
export async function applyObservationMask(
  rt: RuntimeHandle<CodingControlState>,
  entries: ReadonlyArray<StateEntryRecord>,
  maskBeforeEntryId: string,
  options: ApplyObservationMaskOptions = {},
): Promise<void> {
  const artifactDir = options.artifactDir ?? options.projection?.artifactDir;
  const readOnly = options.projection?.readOnlyTools ?? new Set(["read", "grep", "glob"]);
  const minMask = options.minMaskTokens ?? options.projection?.minMaskTokens ?? DEFAULTS.minMaskTokens;
  const prev = rt.state.observationMaskBeforeEntryId;
  const fromIdx = prev ? Math.max(0, entries.findIndex((e) => e.entry_id === prev)) : 0;
  const toIdx = entries.findIndex((e) => e.entry_id === maskBeforeEntryId);
  if (artifactDir && toIdx > 0) {
    for (let i = fromIdx; i < toIdx; i++) {
      const data = entries[i]?.data as CodingStateEntryData | null;
      if (data?.kind !== "conversation.tool_result") continue;
      if (data.offloadedPath || readOnly.has(data.toolName)) continue;
      if (!shouldMaskToolResult(renderToolResultText(data), minMask)) continue;
      await writeToolArtifact(rt, artifactDir, data.toolCallId, formatArtifactContent(data.output, data.error));
    }
  }
  await rt.commit({
    controlState: {
      ...rt.state,
      observationMaskBeforeEntryId: maskBeforeEntryId,
      lastViewRewriteEntryId: rt.headEntryId ?? null,
    },
  });
}

export interface RunEpochCompactionOptions {
  /** Window index of the first tail entry kept verbatim; omit to fold everything (manual `/compact`). */
  readonly cutIndex?: number;
  readonly policy?: CodingCompactionPolicy;
  readonly projection?: ViewProjectionOptions;
  readonly reason?: "auto" | "manual";
  readonly blockingStartedAt?: number;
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
  previous: CodingCompactionEntry | null;
  tailStartEntryId: string | null;
  lastFoldedId: string;
  pinnedUserMessages: string[];
  epoch: number;
  profile: string;
  policy: ResolvedPolicy;
}

export function prepareEpochCompaction(
  state: Pick<CodingControlState, "compactionEpoch" | "modelProfile">,
  entries: ReadonlyArray<StateEntryRecord>,
  options: RunEpochCompactionOptions = {},
): EpochPreparation | null {
  const policy = resolveCompactionPolicy(options.policy);
  const { snapshotIndex, conversationIndices } = layoutActiveWindow(entries);
  const cutIndex = options.cutIndex;
  const foldIndices = cutIndex === undefined ? conversationIndices : conversationIndices.filter(i => i < cutIndex);
  if (!foldIndices.length) return null;
  const folded = foldIndices.map(i => entries[i]!);
  const previous = snapshotIndex >= 0 ? asCompactionEntry(entries[snapshotIndex]!.data) : null;
  const segments = renderHistorySegments(projectCodingMessages(folded, { ...options.projection, historyOnly: true }));
  if (!segments.length && !previous) return null;
  return { folded, segments, previous, policy, epoch: (state.compactionEpoch ?? 0) + 1, profile: state.modelProfile,
    tailStartEntryId: cutIndex === undefined ? null : (entries[cutIndex]?.entry_id ?? null),
    lastFoldedId: folded[folded.length - 1]!.entry_id,
    pinnedUserMessages: mergePinnedUserMessages(previous?.pinnedUserMessages ?? [], folded, policy.pinnedUserMessageTokens) };
}

export async function generateEpochCompaction(
  rt: RuntimeHandle<CodingControlState>, prepared: EpochPreparation,
  signal?: AbortSignal,
  onUsage?: (tokens: number) => void,
): Promise<CodingCompactionEntry | null> {
  const { folded, segments, previous, policy, lastFoldedId, tailStartEntryId, epoch, profile } = prepared;
  const previousSummary = previous?.summary ?? "";
  const chunkRoom = Math.min(
    Math.floor(policy.budget * policy.summaryChunkRatio),
    policy.budget - estimateTextTokens(SNAPSHOT_SYSTEM_PROMPT) -
      estimateTextTokens(buildSnapshotUserPrompt(previousSummary, "")) - 32,
  );
  const chunks = segments.length > 0 && chunkRoom >= 64
    ? chunkSegments(segments, chunkRoom) : [];

  let summary = previousSummary;
  let degradedReason: string | null = segments.length > 0 && chunks.length === 0
    ? "insufficient snapshot input budget" : null;
  for (let index = 0; index < chunks.length; index++) {
    const request: ModelCompleteRequest = {
      system: [{ text: SNAPSHOT_SYSTEM_PROMPT }],
      messages: [{
        role: "user",
        content: [{
          type: "text",
          text: buildSnapshotUserPrompt(summary, chunks[index]!, { index, total: chunks.length }),
        }],
      }],
      maxTokens: policy.summaryMaxTokens,
    };
    if (estimateRequestTokens(request) > policy.budget) {
      degradedReason = "snapshot input budget exceeded";
      break;
    }
    try {
      const { response } = await invokeModel(
        rt,
        profile,
        request,
        {
          idempotencyKey: signal ? `precompact:${epoch}:${lastFoldedId}:${index}` : `compact:${lastFoldedId}:${index}`,
          ...(signal ? { signal, timeoutMs: 18_000, maxAttempts: 1 } : {}),
          stream: false,
          emitDeltas: false,
        },
      );
      const usage = response.usage;
      if (usage) onUsage?.((usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) +
        (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0));
      const text = extractText(response.content);
      if (!text) {
        degradedReason = "empty summary";
        break;
      }
      summary = text;
    } catch (err) {
      if (isCancelledError(err)) throw err;
      degradedReason = err instanceof Error ? err.message.slice(0, 160) : "summarizer failed";
      break;
    }
  }

  const degraded = degradedReason !== null;
  if (signal && (signal.aborted || degraded)) return null;
  return {
    kind: "conversation.compaction",
    summary: degraded ? buildDegradedSnapshot(previousSummary, folded, degradedReason!) : summary,
    compactedUpToEntryId: lastFoldedId,
    format: degraded ? "degraded/v1" : "structured/v1",
    epoch,
    tailStartEntryId,
    pinnedUserMessages: prepared.pinnedUserMessages,
    ...(degraded ? { degraded: true } : {}),
  };
}

/** One commit changes the effective history and its epoch, never during generation. */
export async function installEpochCompaction(
  rt: RuntimeHandle<CodingControlState>, data: CodingCompactionEntry,
): Promise<string> {
  const entryId = `e_${crypto.randomUUID()}`;
  await rt.commit({
    expectedHeadId: rt.headEntryId,
    controlState: {
      ...rt.state,
      stagedCompaction: undefined,
      compactionAnchorId: data.tailStartEntryId ?? entryId,
      compactionEpoch: data.epoch,
      observationMaskBeforeEntryId: null,
      lastViewRewriteEntryId: entryId,
    },
    appendEntries: [{ entryId, kind: "conversation.compaction", data }],
    events: [{ event_type: "coding.compaction_installed", payload: {
      delivery: data.delivery ?? "synchronous", blocking_ms: data.blockingMs ?? 0,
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
  return data ? installEpochCompaction(rt, { ...data, delivery: "synchronous", blockingMs: Math.round(performance.now() - started) }) : null;
}

/** Manual `/compact`: folds the entire active window into a new epoch. */
export async function runCodingCompaction(
  rt: RuntimeHandle<CodingControlState>,
  entries: ReadonlyArray<StateEntryRecord>,
  options: Omit<RunEpochCompactionOptions, "cutIndex" | "reason"> = {},
): Promise<string | null> {
  return runEpochCompaction(rt, entries, { ...options, reason: "manual" });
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
