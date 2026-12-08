import { markdownLanguage } from "@codemirror/lang-markdown";
import { validateGardenerPatch } from "../guardrails.js";
import { markdownFrontMatterLength } from "./doc-state-mirror.js";
import { spokenPower, spokenPowerPattern } from "./spoken-math.js";
import type {
  EditCategory,
  GardenerEdit,
  GardenerPatch,
  MarginSuggestion,
} from "../protocol.js";

export interface ReflexInput {
  readonly docId: string;
  readonly rev: number;
  readonly blockId: string;
  readonly targetText: string;
  readonly protectedTerms?: readonly string[];
  readonly personalIme?: Readonly<Record<string, string>>;
}

interface RuleReplacement {
  readonly from: number;
  readonly to: number;
  readonly expected: string;
  readonly replacement: string;
  readonly category: EditCategory;
}

const COMMON_TYPO_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/便器机器/g, "编辑器"],
  [/长大错/g, "打错"],
  [/大概特改/g, "大改特改"],
  [/整理公正/g, "整理工整"],
  [/不知不觉中去/g, "不知不觉间"],
];

/**
 * Compute non-overlapping inline code / math spans so we never rewrite inside
 * existing `$...$`, `$$...$$`, `` `...` ``, or markdown links.
 */
function findProtectedSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const pattern = /(\$\$[\s\S]*?\$\$|\$[^$\n]+?\$|`[^`\n]+`|\[[^\]]+\]\([^)]+\))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

function isInsideSpan(
  start: number,
  end: number,
  spans: ReadonlyArray<{ start: number; end: number }>,
): boolean {
  return spans.some((s) => start < s.end && end > s.start);
}

function collectRuleMatches(
  text: string,
  protectedTerms: ReadonlySet<string>,
  personalIme: Readonly<Record<string, string>>,
): RuleReplacement[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith("```") || trimmed.startsWith("$$")) {
    return [];
  }

  const protectedSpans = findProtectedSpans(text);
  const candidates: RuleReplacement[] = [];

  const addCandidate = (
    from: number,
    to: number,
    replacement: string,
    category: EditCategory,
  ) => {
    const expected = text.slice(from, to);
    if (expected === replacement) return;
    if (from === to && protectedSpans.some(span => from > span.start && from < span.end)) return;
    if ([...protectedTerms].some(term => {
      const offset = term ? text.indexOf(term, Math.max(0, from - term.length + 1)) : -1;
      return offset !== -1 && offset < to;
    })) return;
    if (isInsideSpan(from, to, protectedSpans)) return;
    if (candidates.some((c) => from < c.to && to > c.from)) return;
    candidates.push({ from, to, expected, replacement, category });
  };

  // 1. Input-method homophone typos
  for (const [regex, replacement] of COMMON_TYPO_MAP) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      addCandidate(m.index, m.index + m[0].length, replacement, "typo");
    }
  }

  for (const [original, replacement] of Object.entries(personalIme)) {
    if (!original) continue;
    let from = text.indexOf(original);
    while (from >= 0) {
      const to = from + original.length;
      const insideAsciiWord = /^[a-z]+$/i.test(original) && (/[\w]/.test(text[from - 1] ?? "") || /[\w]/.test(text[to] ?? ""));
      if (!insideAsciiWord) addCandidate(from, to, replacement, "typo");
      from = text.indexOf(original, from + original.length);
    }
  }

  // 2. Oral math phrases -> standard LaTeX
  for (const expression of text.matchAll(spokenPowerPattern())) {
    const [, a, aPower, b, bPower] = expression;
    const body = spokenPower(a, aPower, b, bPower);
    addCandidate(expression.index, expression.index + expression[0].length, `$${body}$`, "latex");
  }

  // 3. Only high-signal identifiers: hyphenated English prose is not code.
  const codeIdentPattern =
    /(?<![A-Za-z0-9_`./\\:@#%+~-])([a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+|[A-Z][a-zA-Z0-9]+\.[a-z][a-zA-Z0-9]+|duya-(?:kerneld|kernel|sdk))(?![A-Za-z0-9_`./\\:@#%+~-])/g;
  let cm: RegExpExecArray | null;
  while ((cm = codeIdentPattern.exec(text)) !== null) {
    const ident = cm[1];
    addCandidate(cm.index, cm.index + ident.length, `\`${ident}\``, "inline_code");
  }

  // 4. Space Latin words, not Chinese dates, ordinals, or measurement counts.
  const cjkLatinPattern = /([\u4e00-\u9fff])([A-Za-z`])/g;
  let clm: RegExpExecArray | null;
  while ((clm = cjkLatinPattern.exec(text)) !== null) {
    addCandidate(clm.index + 1, clm.index + 1, " ", "punctuation");
  }
  const latinCjkPattern = /([A-Za-z`])([\u4e00-\u9fff])/g;
  let lcm: RegExpExecArray | null;
  while ((lcm = latinCjkPattern.exec(text)) !== null) {
    addCandidate(lcm.index + 1, lcm.index + 1, " ", "punctuation");
  }

  // Only normalize ASCII punctuation immediately between Han characters.
  // Numeric separators, URLs, English prose, and protected spans are left alone.
  const punctuation: Record<string, string> = { ",": "，", ";": "；", "?": "？", "!": "！" };
  for (const match of text.matchAll(/(?<=\p{Script=Han})[,;?!](?=\p{Script=Han})/gu)) {
    addCandidate(match.index, match.index + 1, punctuation[match[0]], "punctuation");
  }

  return candidates.sort((a, b) => a.from - b.from);
}

/**
 * Deterministic fast-track paragraph reflex. Used both as a zero-latency local
 * pass in the UI and as the fallback/pre-pass in the duya-notebook harness.
 */
export function runParagraphReflex(input: ReflexInput): GardenerPatch | null {
  const protectedTerms = new Set(input.protectedTerms ?? []);
  const replacements = collectRuleMatches(input.targetText, protectedTerms, input.personalIme ?? {});
  if (replacements.length === 0) return null;

  const edits: GardenerEdit[] = replacements.map((r) => ({
    from_offset: r.from,
    to_offset: r.to,
    expected_text: r.expected,
    replacement: r.replacement,
    category: r.category,
  }));

  const patch: GardenerPatch = {
    patch_id: `reflex-${input.docId}-${input.rev}-${input.blockId}`,
    doc_id: input.docId,
    base_rev: input.rev,
    block_id: input.blockId,
    tier: "L1_SILENT",
    edits,
  };

  const validated = validateGardenerPatch({
    patch,
    currentBlockText: input.targetText,
    isHotZone: false,
    isUserLocked: false,
  });

  if (!validated.accepted || !validated.effectiveTier) {
    return null;
  }

  return {
    ...patch,
    tier: validated.effectiveTier,
  };
}

/**
 * Slow-track whole-document gardener checks for structural or cross-paragraph
 * issues. Emits L2_MARGIN suggestions only (never mutates prose silently).
 */
export function runWholeDocGardener(
  docId: string,
  rev: number,
  fullText: string,
): MarginSuggestion[] {
  if (fullText.length > 120_000) return [];
  const lines = fullText.split(/\r\n|\n|\r/);
  const lineStarts = [0];
  for (const match of fullText.matchAll(/\r\n|\n|\r/g)) lineStarts.push(match.index + match[0].length);
  const lineAt = (offset: number) => {
    let lo = 0, hi = lineStarts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid;
    }
    return lo + 1;
  };
  const fenceWarnings: Array<{ line: number; delimiter: string }> = [];
  const opaque: Array<{ from: number; to: number }> = [];
  const frontMatter = markdownFrontMatterLength(fullText);
  if (frontMatter) opaque.push({ from: 0, to: frontMatter });
  markdownLanguage.parser.parse(fullText).iterate({
    enter(node) {
      if (node.name !== "FencedCode" && node.name !== "CodeBlock" && node.name !== "HTMLBlock") return;
      if (node.to <= frontMatter) return false;
      opaque.push({ from: node.from, to: node.to });
      if (node.name === "FencedCode") {
        const marks = node.node.getChildren("CodeMark");
        if (marks.length === 1) fenceWarnings.push({ line: lineAt(marks[0].from), delimiter: fullText.slice(marks[0].from, marks[0].to) });
      }
      return false;
    },
  });
  let opaqueIndex = 0;
  let openMath: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (!/^ {0,3}\$\$[ \t]*$/.test(lines[i])) continue;
    const offset = lineStarts[i] + lines[i].indexOf("$");
    while (opaqueIndex < opaque.length && opaque[opaqueIndex].to <= offset) opaqueIndex++;
    if (opaque[opaqueIndex]?.from <= offset) continue;
    openMath = openMath === undefined ? i + 1 : undefined;
  }

  // Flag actual broken rendering; prefer silence to generic prose-length tips.
  const suggestions = fenceWarnings.map(({ line, delimiter }): MarginSuggestion => ({
    suggestion_id: `margin-fence-${docId}-${line}`,
    doc_id: docId,
    base_rev: rev,
    block_id: `line-${line}`,
    line_number: line,
    title: "未闭合的代码块",
    note: `第 ${line} 行开启的代码块缺少结束 ${delimiter} 标记。`,
  }));
  if (openMath !== undefined) suggestions.push({
    suggestion_id: `margin-math-${docId}-${openMath}`,
    doc_id: docId,
    base_rev: rev,
    block_id: `line-${openMath}`,
    line_number: openMath,
    title: "未闭合的公式块",
    note: `第 ${openMath} 行的 $$ 块级公式缺少结束标记。`,
  });
  return suggestions.sort((a, b) => a.line_number - b.line_number).slice(0, 5);
}
