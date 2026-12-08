import { findMarkdownProtectedRanges } from "./doc-state-mirror.js";
import { runParagraphReflex, type ReflexInput } from "./local-reflex.js";
import type { GardenerPatch } from "../protocol.js";
import { validateGardenerPatch } from "../guardrails.js";

export function runTierZero(input: ReflexInput, document: string, from: number): GardenerPatch | null {
  // The editor must not run a quadratic comparison over a large pasted wall of text.
  if (input.targetText.length > 1_800 || document.length > 120_000 || document.slice(from, from + input.targetText.length) !== input.targetText) return null;
  const patch = runParagraphReflex(input);
  if (!patch) return null;
  const ranges = findMarkdownProtectedRanges(document);
  const edits = patch.edits.filter(edit => !ranges.some(range =>
    range.from < from + edit.to_offset && range.to > from + edit.from_offset));
  if (!edits.length) return null;
  const safe = { ...patch, tier: "L1_SILENT" as const, edits };
  return validateGardenerPatch({ patch: safe, currentBlockText: input.targetText, isHotZone: false, isUserLocked: false }).effectiveTier === "L1_SILENT"
    ? safe : null;
}
