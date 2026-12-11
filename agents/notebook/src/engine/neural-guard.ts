import katex from "katex";
import { isBoundedExpressionRewrite } from "../guardrails.js";
import { z } from "zod";
import type { GardenerEdit, PatchTier } from "../protocol.js";
import { findMarkdownProtectedRanges, findUniqueSpan, type DocBlockContext, type TextSpan } from "./doc-state-mirror.js";

const literalText = z.string().min(1).max(256).refine((text) =>
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text),
);
const spanText = literalText.refine((text) => text.trim().length > 0);

/** Model output supplies literal anchors, never offsets, confidence, or a tier. */
export const SparseSpanSchema = z.strictObject({
  expected_text: spanText,
  replacement: spanText,
  // Context is matched verbatim within the block and may consist of spaces.
  left_ctx: literalText.or(z.literal("")).optional(),
  right_ctx: literalText.or(z.literal("")).optional(),
  category: z.enum(["inline_code", "latex", "ime", "grammar", "uncertain", "expression"]),
});
export const SparseSpansSchema = z.array(SparseSpanSchema).min(1).max(8);
export type SparseSpan = z.infer<typeof SparseSpanSchema>;

export interface NeuralGuardInput {
  readonly context: DocBlockContext;
  readonly spans: unknown;
  readonly protectedTerms?: readonly string[];
  readonly allowExpressionRewrite?: boolean;
  readonly ime?: {
    /** Exact, context-independent corrections approved locally, never model-supplied. */
    readonly approvedReplacements: ReadonlyMap<string, string>;
    /** One unambiguous, lowercase, toneless pinyin key sequence, or undefined. */
    readonly keysForHan: (character: string) => string | undefined;
  };
}

export type NeuralGuardResult =
  | { readonly decision: "REJECT"; readonly reason: string }
  | { readonly decision: PatchTier; readonly edits: readonly GardenerEdit[] };

function reject(reason: string): NeuralGuardResult {
  return { decision: "REJECT", reason };
}

function overlaps(left: TextSpan, right: TextSpan): boolean {
  return left.from < right.to && right.from < left.to;
}

function hitsTerm(text: string, span: TextSpan, term: string): boolean {
  if (!term) return false;
  const from = text.indexOf(term, Math.max(0, span.from - term.length + 1));
  return from !== -1 && from < span.to;
}

const identifier = /^[A-Za-z][A-Za-z0-9]*(?:[_.-][A-Za-z0-9]+)*$/;
const technicalIdentifier = /^(?:[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+|[A-Z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*)$/;
const tokenNeighbor = /[\p{L}\p{M}\p{N}_./\\:@#%+~`$-]/u;

function isStandalone(text: string, { from, to }: TextSpan): boolean {
  // Look at whole code points, including astral letters adjacent to the anchor.
  const left = /.$/su.exec(text.slice(Math.max(0, from - 2), from))?.[0] ?? "";
  const right = /^./su.exec(text.slice(to, to + 2))?.[0] ?? "";
  return !tokenNeighbor.test(left) && !tokenNeighbor.test(right);
}

function isValidMath(body: string): boolean {
  if (!body || body !== body.trim() || /[$`]/.test(body)) return false;
  let requiresTrust = false;
  try {
    katex.renderToString(body, {
      throwOnError: true,
      strict: "error",
      maxExpand: 100,
      maxSize: 10,
      trust: () => { requiresTrust = true; return false; },
    });
    return !requiresTrust;
  } catch {
    return false;
  }
}

function preservesSimpleMath(source: string, body: string): boolean {
  if (source === body && /^(?:[A-Za-z]\^[23]|[A-Za-z](?:\^[23])?(?: *[+=-] *[A-Za-z](?:\^[23])?)+)$/.test(source)) {
    return true;
  }
  const power = /^([A-Za-z]) *的? *([平方立]{2})(?: *加 *([A-Za-z]) *的? *([平方立]{2}))?$/.exec(source);
  if (!power) return false;
  const term = (variable: string, exponent: string) =>
    exponent === "平方" ? `${variable}^2` : exponent === "立方" ? `${variable}^3` : undefined;
  const left = term(power[1], power[2]);
  const right = power[3] ? term(power[3], power[4]) : undefined;
  return left !== undefined && (!power[3] || right !== undefined) &&
    body === (right ? `${left} + ${right}` : left);
}

function closePinyinKeys(left: string, right: string): boolean {
  if (!/^[a-z]{1,6}$/.test(left) || !/^[a-z]{1,6}$/.test(right) || left.length !== right.length) return false;
  const changes = Array.from(left, (key, i) => key === right[i] ? -1 : i).filter((i) => i !== -1);
  if (changes.length === 0) return true;
  if (changes.length !== 1) return false;
  const i = changes[0];
  return ["qwertyuiop", "asdfghjkl", "zxcvbnm"].some((row) =>
    row.includes(left[i]) && row.includes(right[i]) && Math.abs(row.indexOf(left[i]) - row.indexOf(right[i])) === 1,
  );
}

function isApprovedIme(source: string, replacement: string, ime: NeuralGuardInput["ime"]): boolean {
  if (!ime || ime.approvedReplacements.get(source) !== replacement) return false;
  if (!/^\p{Script=Han}{2,8}$/u.test(source) || !/^\p{Script=Han}{2,8}$/u.test(replacement)) return false;
  const left = Array.from(source);
  const right = Array.from(replacement);
  if (left.length !== right.length) return false;
  const changes = left.flatMap((character, i) => character === right[i] ? [] : [i]);
  if (changes.length !== 1) return false;
  const i = changes[0];
  const before = ime.keysForHan(left[i]);
  const after = ime.keysForHan(right[i]);
  return before !== undefined && after !== undefined && closePinyinKeys(before, after);
}

/** Validate an atomic model response; callers must still check live revision/locks on apply. */
export function validateNeuralSpans(input: NeuralGuardInput): NeuralGuardResult {
  const { context, protectedTerms = [] } = input;
  const parsed = SparseSpansSchema.safeParse(input.spans);
  if (!parsed.success) return reject("Invalid sparse spans");
  const { blockText, documentText, from, to } = context;
  if (documentText.length > 256 * 1024 || !Number.isSafeInteger(from) || from < 0 ||
      to !== from + blockText.length || to > documentText.length || documentText.slice(from, to) !== blockText) {
    return reject("Invalid document context");
  }
  const protectedRanges = findMarkdownProtectedRanges(documentText);
  const edits: Array<{ span: TextSpan; edit: GardenerEdit; markup: boolean }> = [];
  let decision: PatchTier = "L1_SILENT";

  for (const { expected_text, replacement, left_ctx, right_ctx, category } of parsed.data) {
    const anchor = findUniqueSpan(blockText, expected_text, { left: left_ctx, right: right_ctx });
    if (!anchor || expected_text === replacement) return reject("Missing, ambiguous, or unchanged anchor");
    const span = { from: from + anchor.from, to: from + anchor.to };
    if (protectedRanges.some((range) => overlaps(range, span)) ||
        protectedTerms.some((term) => hitsTerm(documentText, span, term))) {
      return reject("Anchor overlaps protected text");
    }
    if (edits.some((previous) => overlaps(previous.span, span))) return reject("Overlapping sparse spans");

    let silent = false;
    const markup = category === "inline_code" || category === "latex";
    const standalone = markup && isStandalone(documentText, span);
    if (category === "inline_code") {
      if (!identifier.test(expected_text) || replacement !== `\`${expected_text}\``) {
        return reject("Inline code must wrap an unchanged identifier");
      }
      silent = standalone && technicalIdentifier.test(expected_text);
    } else if (category === "latex") {
      if (!/^\$[^$]+\$$/.test(replacement) || !isValidMath(replacement.slice(1, -1))) {
        return reject("Invalid or unsupported inline math");
      }
      silent = standalone && preservesSimpleMath(expected_text, replacement.slice(1, -1));
    } else if (category === "expression") {
      const numbers = (text: string) => text.match(/[+-]?\p{N}+(?:[.,]\p{N}+)*(?:[%％])?/gu) ?? [];
      if (JSON.stringify(numbers(expected_text)) !== JSON.stringify(numbers(replacement))) {
        return reject("Expression rewrite changes numbers");
      }
      silent = input.allowExpressionRewrite === true && parsed.data.length === 1 && isBoundedExpressionRewrite(expected_text, replacement);
    } else if (category === "ime") {
      silent = isApprovedIme(expected_text, replacement, input.ime);
    }
    if (!silent) decision = "L2_MARGIN";
    edits.push({ span, markup, edit: {
      from_offset: anchor.from,
      to_offset: anchor.to,
      expected_text,
      replacement,
      category: category === "ime" ? "typo" : markup || category === "expression" ? category : "markdown",
    } });
  }

  // Reparse the combined output: two individually safe edits can still alter
  // adjacent markup or form new Markdown constructs when applied together.
  edits.sort((a, b) => a.span.from - b.span.from);
  const expectedRanges: TextSpan[] = [];
  let last = 0;
  let delta = 0;
  let rangeIndex = 0;
  let patched = "";
  const carryRanges = (until: number) => {
    while (rangeIndex < protectedRanges.length && protectedRanges[rangeIndex].to <= until) {
      const range = protectedRanges[rangeIndex++];
      expectedRanges.push({ from: range.from + delta, to: range.to + delta });
    }
  };
  for (const { span, edit, markup } of edits) {
    carryRanges(span.from);
    patched += documentText.slice(last, span.from) + edit.replacement;
    if (markup) expectedRanges.push({ from: span.from + delta, to: patched.length });
    last = span.to;
    delta += edit.replacement.length - edit.expected_text.length;
  }
  carryRanges(documentText.length);
  patched += documentText.slice(last);
  const actualRanges = findMarkdownProtectedRanges(patched);
  if (actualRanges.length !== expectedRanges.length || actualRanges.some((range, i) =>
    range.from !== expectedRanges[i].from || range.to !== expectedRanges[i].to,
  )) return reject("Edits change surrounding Markdown structure");

  return { decision, edits: edits.map(({ edit }) => edit) };
}
