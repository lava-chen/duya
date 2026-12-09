import type { StateEntryRecord } from "@duya-ai/protocol";
import type { CodingStateEntryData } from "../../protocol.js";
import { estimateBlockTokens, estimateTextTokens } from "./budget.js";
import { renderToolResultText } from "./observation-mask.js";

/** Unmasked token estimate of one entry as it would appear in the view. */
export function estimateEntryTokens(entry: StateEntryRecord): number {
  if (entry.kind === "coding.subagent_report") {
    const report = entry.data;
    if (report && typeof report === "object" && !Array.isArray(report) &&
        (report.status === "failed" || report.status === "budget_exhausted") && typeof report.summary === "string") {
      return estimateTextTokens(report.summary.slice(0, 1200)) + 150;
    }
  }
  const data = entry.data as CodingStateEntryData | null;
  if (!data || typeof data !== "object") return 0;
  switch (data.kind) {
    case "conversation.user_msg":
    case "conversation.assistant_turn": {
      let total = 4;
      for (const block of data.content) total += estimateBlockTokens(block);
      return total;
    }
    case "conversation.tool_result":
      return estimateTextTokens(renderToolResultText(data)) + 8;
    default:
      return 0;
  }
}

export interface SafeBoundaryOptions {
  /** Minimum number of complete assistant steps kept verbatim in the tail. */
  readonly keepRecentSteps: number;
  /** Extend the tail backwards until it carries at least this many tokens. */
  readonly minTailTokens?: number;
  /** Never let the extended tail grow beyond this many tokens. */
  readonly maxTailTokens?: number;
}

/**
 * Returns the indices (within `indices`) at which the window can be cut without
 * separating an `assistant(tool_use…)` from its `tool_result`s. Providers reject
 * orphaned tool calls/results with 400s, so cuts only land before a user message
 * or an assistant turn once every earlier tool call has its result.
 */
export function listSafeCutPositions(
  entries: ReadonlyArray<StateEntryRecord>,
  indices: ReadonlyArray<number>,
): number[] {
  const open = new Set<string>();
  const cuts: number[] = [];
  for (let pos = 0; pos < indices.length; pos++) {
    const data = entries[indices[pos]!]?.data as CodingStateEntryData | null;
    if (!data || typeof data !== "object") continue;
    if (data.kind === "conversation.user_msg") {
      // A fresh (non-steer) user turn implies earlier calls were settled or abandoned.
      if (!data.isSteer) open.clear();
      if (open.size === 0) cuts.push(pos);
    } else if (data.kind === "conversation.assistant_turn") {
      if (open.size === 0) cuts.push(pos);
      for (const block of data.content) {
        if (block.type === "tool_use") open.add(block.id);
      }
    } else if (data.kind === "conversation.tool_result") {
      open.delete(data.toolCallId);
    }
  }
  return cuts;
}

/**
 * Picks the cut position (index into `indices`) that folds as much as possible
 * while keeping at least `keepRecentSteps` assistant steps (and `minTailTokens`)
 * verbatim. Returns 0 when nothing can be folded safely.
 */
export function findSafeBoundary(
  entries: ReadonlyArray<StateEntryRecord>,
  indices: ReadonlyArray<number>,
  options: SafeBoundaryOptions,
): number {
  const cuts = listSafeCutPositions(entries, indices);
  if (cuts.length === 0) return 0;

  // Suffix step counts and token sums for each position.
  const n = indices.length;
  const stepsFrom = new Array<number>(n + 1).fill(0);
  const tokensFrom = new Array<number>(n + 1).fill(0);
  for (let pos = n - 1; pos >= 0; pos--) {
    const entry = entries[indices[pos]!]!;
    const isStep = entry.kind === "conversation.assistant_turn";
    stepsFrom[pos] = stepsFrom[pos + 1]! + (isStep ? 1 : 0);
    tokensFrom[pos] = tokensFrom[pos + 1]! + estimateEntryTokens(entry);
  }

  const minTail = options.minTailTokens ?? 0;
  const maxTail = options.maxTailTokens ?? Number.POSITIVE_INFINITY;
  let chosen = 0;
  for (let c = cuts.length - 1; c >= 0; c--) {
    const pos = cuts[c]!;
    if (pos === 0) break;
    if (stepsFrom[pos]! < options.keepRecentSteps) continue;
    if (chosen === 0) {
      chosen = pos;
      if (tokensFrom[pos]! >= minTail) break;
      continue;
    }
    // Extending the tail for the token floor must not exceed the ceiling.
    if (tokensFrom[pos]! > maxTail) break;
    chosen = pos;
    if (tokensFrom[pos]! >= minTail) break;
  }
  return chosen;
}
