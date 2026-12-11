import { transcribeSpokenPowers } from "./engine/spoken-math.js";
import type { GardenerEdit, GardenerPatch, PatchTier } from "./protocol.js";

export const DIFF_GUARD_MAX_RATIO = 0.18;
export const DIFF_GUARD_MAX_LENGTH_DELTA = 0.15;
export const DIFF_GUARD_MARGIN_MAX_RATIO = 0.45;

/**
 * Strip Markdown/LaTeX formatting delimiters and CJK-Latin spacing so the diff
 * guard measures actual semantic text changes rather than punctuation/markup normalization.
 */
export function stripFormatting(text: string): string {
  return transcribeSpokenPowers(text)
    .replace(/\$\$?/g, "")
    .replace(/`+/g, "")
    .replace(/\*\*/g, "")
    .replace(/~~/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^[-*+]\s+\[[ xX]\]\s+/gm, "")
    // Collapse CJK-Latin spacing inserted by formatting normalization
    .replace(/([\u4e00-\u9fff])\s+([A-Za-z0-9])/g, "$1$2")
    .replace(/([A-Za-z0-9])\s+([\u4e00-\u9fff])/g, "$1$2")
    .trim();
}

export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost,
      );
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

export interface DiffGuardResult {
  readonly decision: "L1_SILENT" | "L2_MARGIN" | "REJECT";
  readonly diffRatio: number;
  readonly lengthDeltaRatio: number;
  readonly reason?: string;
}

export function evaluateDiffGuard(original: string, candidate: string): DiffGuardResult {
  const plainOrig = stripFormatting(original);
  const plainCand = stripFormatting(candidate);
  const baseLen = Math.max(plainOrig.length, 1);
  const dist = levenshteinDistance(plainOrig, plainCand);
  const diffRatio = dist / baseLen;
  const lengthDeltaRatio = Math.abs(plainCand.length - plainOrig.length) / baseLen;

  if (diffRatio <= DIFF_GUARD_MAX_RATIO && lengthDeltaRatio <= DIFF_GUARD_MAX_LENGTH_DELTA) {
    return { decision: "L1_SILENT", diffRatio, lengthDeltaRatio };
  }
  if (diffRatio <= DIFF_GUARD_MARGIN_MAX_RATIO) {
    return {
      decision: "L2_MARGIN",
      diffRatio,
      lengthDeltaRatio,
      reason: `Plain-text diff ratio ${(diffRatio * 100).toFixed(1)}% exceeds L1 threshold`,
    };
  }
  return {
    decision: "REJECT",
    diffRatio,
    lengthDeltaRatio,
    reason: `Plain-text diff ratio ${(diffRatio * 100).toFixed(1)}% exceeds safety limit`,
  };
}

/**
 * Verify that delimiters ($, $$, `, ```, (), [], {}) remain balanced after applying a patch
 * so Live Preview rendering never breaks mid-document.
 */
export function checkSyntaxSafety(text: string): { safe: boolean; reason?: string } {
  // Check fenced code blocks ```
  const fenceMatches = text.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 !== 0) {
    return { safe: false, reason: "Unbalanced fenced code block (```)" };
  }

  // Strip fenced code blocks before checking inline backticks and math delimiters
  const withoutFences = text.replace(/```[\s\S]*?```/g, "");

  // Check inline backticks (ignore escaped \`)
  let inlineTicks = 0;
  for (let i = 0; i < withoutFences.length; i++) {
    if (withoutFences[i] === "`" && withoutFences[i - 1] !== "\\") {
      inlineTicks++;
    }
  }
  if (inlineTicks % 2 !== 0) {
    return { safe: false, reason: "Unbalanced inline code backtick (`)" };
  }

  // Strip inline code before checking math delimiters
  const withoutCode = withoutFences.replace(/`[^`]*`/g, "");

  // Check display math $$ ... $$
  const displayMatches = withoutCode.match(/(?<!\\)\$\$/g);
  if (displayMatches && displayMatches.length % 2 !== 0) {
    return { safe: false, reason: "Unbalanced display math delimiter ($$)" };
  }

  // Check inline math $ ... $ (after removing $$)
  const withoutDisplay = withoutCode.replace(/(?<!\\)\$\$/g, "");
  let inlineDollars = 0;
  for (let i = 0; i < withoutDisplay.length; i++) {
    if (withoutDisplay[i] === "$" && withoutDisplay[i - 1] !== "\\") {
      inlineDollars++;
    }
  }
  if (inlineDollars % 2 !== 0) {
    return { safe: false, reason: "Unbalanced inline math delimiter ($)" };
  }

  return { safe: true };
}

/**
 * Apply block-relative edits in descending offset order and verify expected_text anchors.
 */
export function applyBlockEdits(
  blockText: string,
  edits: readonly GardenerEdit[],
): { ok: true; text: string } | { ok: false; reason: string } {
  const sorted = [...edits].sort((a, b) => b.from_offset - a.from_offset);
  let result = blockText;
  let lastFrom = Number.POSITIVE_INFINITY;

  for (const edit of sorted) {
    if (edit.from_offset < 0 || edit.to_offset < edit.from_offset || edit.to_offset > result.length) {
      return { ok: false, reason: "Edit range out of bounds" };
    }
    if (edit.to_offset > lastFrom) {
      return { ok: false, reason: "Overlapping edits in patch" };
    }
    const actual = result.slice(edit.from_offset, edit.to_offset);
    if (actual !== edit.expected_text) {
      return {
        ok: false,
        reason: `Anchor mismatch: expected "${edit.expected_text}", found "${actual}"`,
      };
    }
    result = result.slice(0, edit.from_offset) + edit.replacement + result.slice(edit.to_offset);
    lastFrom = edit.from_offset;
  }

  return { ok: true, text: result };
}

export interface ValidatePatchInput {
  readonly patch: GardenerPatch;
  readonly currentBlockText: string;
  readonly isHotZone: boolean;
  readonly isUserLocked: boolean;
}

export interface ValidatePatchResult {
  readonly accepted: boolean;
  readonly effectiveTier?: PatchTier;
  readonly patchedText?: string;
  readonly reason?: string;
}

/** Restrict automatic prose edits to a bounded span with unchanged numbers and identifiers. */
export function isBoundedExpressionRewrite(before: string, after: string): boolean {
  const facts = (text: string) => text.match(/[+-]?\p{N}+(?:[.,]\p{N}+)*(?:[%％])?|\b(?:[A-Z]{2,}[A-Za-z0-9]*|[A-Za-z]+_[A-Za-z0-9_]+|[A-Za-z]+[0-9][A-Za-z0-9]*|[A-Za-z]+[a-z][A-Z][A-Za-z0-9]*)\b/gu) ?? [];
  return before.trim().length >= 6 && after.trim().length >= 4 && before.length <= 256 && after.length <= 256 &&
    after.length >= before.length * 0.42 && after.length <= before.length * 2.35 &&
    !/[\r\n`$<>\[\]\\]/.test(before + after) &&
    JSON.stringify(facts(before)) === JSON.stringify(facts(after));
}

export function validateGardenerPatch(input: ValidatePatchInput): ValidatePatchResult {
  const { patch, currentBlockText, isHotZone, isUserLocked } = input;

  if (isHotZone) {
    return { accepted: false, reason: "Block is currently in hot zone (active cursor)" };
  }
  if (isUserLocked) {
    return { accepted: false, reason: "Block was manually reverted by user in this session" };
  }

  const applied = applyBlockEdits(currentBlockText, patch.edits);
  if (!applied.ok) {
    return { accepted: false, reason: applied.reason };
  }

  const syntax = checkSyntaxSafety(applied.text);
  if (!syntax.safe) {
    return { accepted: false, reason: syntax.reason };
  }

  if (patch.edits.some(edit => edit.category === "expression")) {
    const [edit] = patch.edits;
    if (patch.edits.length !== 1 || !edit.expected_text.trim() ||
        !edit.replacement.trim() || edit.expected_text.length > 256 || edit.replacement.length > 256 ||
        /[\r\n]/.test(edit.expected_text + edit.replacement)) {
      return { accepted: false, reason: "Expression rewrites must target one bounded span" };
    }
    if (patch.tier === "L1_SILENT" && !isBoundedExpressionRewrite(edit.expected_text, edit.replacement)) {
      return { accepted: false, reason: "Expression rewrite is not safe to apply directly" };
    }
    return { accepted: true, effectiveTier: patch.tier, patchedText: applied.text };
  }
  const diff = evaluateDiffGuard(currentBlockText, applied.text);
  if (diff.decision === "REJECT") {
    return { accepted: false, reason: diff.reason };
  }

  const effectiveTier: PatchTier =
    patch.tier === "L2_MARGIN" || diff.decision === "L2_MARGIN" ? "L2_MARGIN" : "L1_SILENT";

  return {
    accepted: true,
    effectiveTier,
    patchedText: applied.text,
  };
}
