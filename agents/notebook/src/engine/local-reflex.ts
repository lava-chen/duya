import { validateGardenerPatch } from "../guardrails.js";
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

const ORAL_MATH_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/([a-zA-Z])\s*平方\s*加\s*([a-zA-Z])\s*平方/g, "$$$1^2 + $2^2$$"],
  [/([a-zA-Z])\s*的?\s*平方/g, "$$$1^2$$"],
  [/([a-zA-Z])\s*的?\s*立方/g, "$$$1^3$$"],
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
    if (!expected || expected === replacement) return;
    if (protectedTerms.has(expected)) return;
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

  // 2. Oral math phrases -> standard LaTeX
  for (const [regex, template] of ORAL_MATH_MAP) {
    const singleRegex = new RegExp(regex.source, regex.flags.replace("g", ""));
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const rendered = m[0].replace(singleRegex, template);
      addCandidate(m.index, m.index + m[0].length, rendered, "latex");
    }
  }

  // 3. Bare technical identifiers (snake_case, kebab-case with >=2 parts, dot.method)
  const codeIdentPattern =
    /(?<![A-Za-z0-9_`./-])([a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+|[a-z]+(?:-[a-z0-9]+){1,3}|[A-Z][a-zA-Z0-9]+\.[a-z][a-zA-Z0-9]+)(?![A-Za-z0-9_`])/g;
  let cm: RegExpExecArray | null;
  while ((cm = codeIdentPattern.exec(text)) !== null) {
    const ident = cm[1];
    // Skip common English hyphenated words that are not identifiers
    if (/^(well|long|short|high|low|ui|real)-/i.test(ident)) continue;
    addCandidate(cm.index, cm.index + ident.length, `\`${ident}\``, "inline_code");
  }

  // 4. CJK-Latin / CJK-Digit spacing
  const cjkLatinPattern = /([\u4e00-\u9fff])([A-Za-z0-9`])/g;
  let clm: RegExpExecArray | null;
  while ((clm = cjkLatinPattern.exec(text)) !== null) {
    addCandidate(clm.index + 1, clm.index + 1, " ", "punctuation");
  }
  const latinCjkPattern = /([A-Za-z0-9`])([\u4e00-\u9fff])/g;
  let lcm: RegExpExecArray | null;
  while ((lcm = latinCjkPattern.exec(text)) !== null) {
    addCandidate(lcm.index + 1, lcm.index + 1, " ", "punctuation");
  }

  return candidates.sort((a, b) => a.from - b.from);
}

/**
 * Deterministic fast-track paragraph reflex. Used both as a zero-latency local
 * pass in the UI and as the fallback/pre-pass in the duya-notebook harness.
 */
export function runParagraphReflex(input: ReflexInput): GardenerPatch | null {
  const protectedTerms = new Set(input.protectedTerms ?? []);
  const replacements = collectRuleMatches(input.targetText, protectedTerms);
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
  const suggestions: MarginSuggestion[] = [];
  const lines = fullText.split("\n");

  // 1. Detect unclosed fenced code blocks
  let fenceOpenLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimStart().startsWith("```")) {
      fenceOpenLine = fenceOpenLine === -1 ? i + 1 : -1;
    }
  }
  if (fenceOpenLine !== -1) {
    suggestions.push({
      suggestion_id: `margin-fence-${docId}-${fenceOpenLine}`,
      doc_id: docId,
      base_rev: rev,
      block_id: `line-${fenceOpenLine}`,
      line_number: fenceOpenLine,
      title: "未闭合的代码块",
      note: `第 ${fenceOpenLine} 行开启的代码块缺少结束 \`\`\` 标记，可能导致后续段落渲染异常。`,
    });
  }

  // 2. Detect unclosed display math blocks $$
  let mathOpenLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "$$") {
      mathOpenLine = mathOpenLine === -1 ? i + 1 : -1;
    }
  }
  if (mathOpenLine !== -1) {
    suggestions.push({
      suggestion_id: `margin-math-${docId}-${mathOpenLine}`,
      doc_id: docId,
      base_rev: rev,
      block_id: `line-${mathOpenLine}`,
      line_number: mathOpenLine,
      title: "未闭合的公式块",
      note: `第 ${mathOpenLine} 行的 $$ 块级公式缺少闭合标记。`,
    });
  }

  // 3. Detect long dense paragraphs (> 260 chars)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (
      line.length > 260 &&
      !line.startsWith("#") &&
      !line.startsWith("```") &&
      !line.startsWith(">")
    ) {
      suggestions.push({
        suggestion_id: `margin-dense-${docId}-${i + 1}`,
        doc_id: docId,
        base_rev: rev,
        block_id: `line-${i + 1}`,
        line_number: i + 1,
        title: "段落较长",
        note: `第 ${i + 1} 段超过 260 字，如需提升可读性可考虑拆分为要点列表。`,
      });
      break;
    }
  }

  return suggestions;
}
