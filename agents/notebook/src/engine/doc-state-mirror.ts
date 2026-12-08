import { markdownLanguage } from "@codemirror/lang-markdown";
import type { EditorEvent } from "../protocol.js";

/** Half-open UTF-16 offsets, matching the editor and GardenerEdit. */
export interface TextSpan {
  readonly from: number;
  readonly to: number;
}

/** Match literal adjacent context, but return only the editable span. */
export function findUniqueSpan(
  text: string,
  expected: string,
  { left, right }: { readonly left?: string; readonly right?: string } = {},
): TextSpan | null {
  if (!expected) return null;
  const needle = (left ?? "") + expected + (right ?? "");
  // Empty context means an exact block boundary, not an unanchored substring.
  const boundary = left === "" ? 0 : right === "" ? text.length - needle.length : undefined;
  const match = boundary ?? text.indexOf(needle);
  if (match < 0 || !text.startsWith(needle, match) || (right === "" && match + needle.length !== text.length)) return null;
  // Starting one code unit later also catches overlapping matches.
  if (boundary === undefined && text.indexOf(needle, match + 1) !== -1) return null;
  const from = match + (left?.length ?? 0);
  return { from, to: from + expected.length };
}

const protectedNodes = new Set([
  "FencedCode", "CodeBlock", "InlineCode", "Link", "Image", "Autolink", "URL",
  "LinkReference", "HTMLBlock", "HTMLTag", "CommentBlock", "Comment", "ProcessingInstruction",
  "Escape", "Entity", "HardBreak", "HorizontalRule", "TableDelimiter", "TaskMarker",
]);

export function markdownFrontMatterLength(text: string): number {
  const match = /^\uFEFF?---[ \t]*\r?\n((?:[^\r\n]*\r?\n)*?)(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(text);
  // Do not hide prose bracketed by two Markdown thematic breaks.
  return match && (!match[1].trim() || /^(?:[\w.-]+|"[^"]+"|'[^']+')[ \t]*:/m.test(match[1]))
    ? match[0].length : 0;
}

/** Protect opaque Markdown (including labels) and structural markers, not ordinary prose. */
export function findMarkdownProtectedRanges(text: string, { includePlainLiterals = true } = {}): readonly TextSpan[] {
  const markdown: TextSpan[] = [];
  const frontMatter = markdownFrontMatterLength(text);
  if (frontMatter) markdown.push({ from: 0, to: frontMatter });
  markdownLanguage.parser.parse(text).iterate({
    enter(node) {
      if (node.to <= frontMatter) return false;
      if (!protectedNodes.has(node.name) && !node.name.endsWith("Mark")) return;
      let from = node.from;
      // Lezer starts indented code at its first content character, but the
      // leading indentation is structural too.
      if (node.name === "CodeBlock") {
        while (from > 0 && (text[from - 1] === " " || text[from - 1] === "\t")) from--;
      }
      markdown.push({ from, to: node.to });
      return false;
    },
  });
  for (const match of text.matchAll(/!?\[\[[^\r\n]*?(?:\]\]|(?=\r?$))/gm)) {
    markdown.push({ from: match.index, to: match.index + match[0].length });
  }

  if (includePlainLiterals) {
    // Bare paths and handles are often pasted before the author adds backticks.
    const literalPaths = /(?<![A-Za-z0-9_:/])(?:\.{1,2}\/|~\/|\/[A-Za-z_.0-9]|[A-Za-z]:\\)[^\s<>()`"'“”‘’，。；！？、]+|(?<![A-Za-z0-9_/])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|(?<![A-Za-z0-9_])(?:--[a-zA-Z][a-zA-Z0-9_-]*|@[a-zA-Z0-9][a-zA-Z0-9_.-]+)/g;
    for (const match of text.matchAll(literalPaths)) {
      markdown.push({ from: match.index, to: match.index + match[0].length });
    }
    // Preserve explicit verbatim quotations; the author can ask for a correction manually.
    for (const match of text.matchAll(/「[^」\r\n]+」|『[^』\r\n]+』|“[^”\r\n]+”/g)) {
      markdown.push({ from: match.index, to: match.index + match[0].length });
    }
  }

  // Lezer doesn't parse notebook math. An unfinished delimiter protects through
  // the line (inline) or EOF (display), so partial input cannot be rewritten.
  const opaque = mergeRanges(markdown);
  const math: TextSpan[] = [];
  let cursor = 0;
  let open: { from: number; width: number } | undefined;
  for (const token of text.matchAll(/\\[^\r\n]|\$+|\r\n?|\n/g)) {
    const from = token.index;
    if (token[0][0] === "\r" || token[0] === "\n") {
      if (open?.width === 1) {
        math.push({ from: open.from, to: from });
        open = undefined;
      }
      continue;
    }
    if (token[0][0] !== "$") continue;
    while (cursor < opaque.length && opaque[cursor].to <= from) cursor++;
    if (opaque[cursor]?.from <= from) continue;
    if (open) {
      if (token[0].length !== open.width) continue;
      math.push({ from: open.from, to: from + token[0].length });
      open = undefined;
    } else {
      open = { from, width: token[0].length };
    }
  }
  if (open) math.push({ from: open.from, to: text.length });
  return mergeRanges([...opaque, ...math]);
}

function mergeRanges(ranges: TextSpan[]): TextSpan[] {
  const merged: TextSpan[] = [];
  for (const span of ranges.sort((a, b) => a.from - b.from || a.to - b.to)) {
    const last = merged.at(-1);
    if (last && span.from < last.to) {
      merged[merged.length - 1] = { from: last.from, to: Math.max(last.to, span.to) };
    } else if (span.to > span.from) {
      merged.push(span);
    }
  }
  return merged;
}

export interface DocBlockContext extends TextSpan {
  readonly docId: string;
  readonly rev: number;
  readonly blockId: string;
  readonly documentText: string;
  readonly blockText: string;
}

type SnapshotEvent = Extract<EditorEvent, { type: "doc.save" | "editor.doc_idle" }>;
type SettledEvent = Extract<EditorEvent, { type: "editor.block_settled" }>;

/** One latest revision per open document; callers should forget closed documents. */
export class DocStateMirror {
  readonly #documents = new Map<string, { rev: number; text?: string; conflicted?: boolean }>();

  update(event: SnapshotEvent): boolean {
    const { doc_id: id, rev } = event;
    const text = event.type === "doc.save" ? event.content : event.full_text;
    const current = this.#documents.get(id);
    if (current && (rev < current.rev || (rev === current.rev && current.conflicted))) return false;
    if (current?.rev === rev && current.text !== undefined && current.text !== text) {
      this.#documents.set(id, { rev, conflicted: true });
      return false;
    }
    this.#documents.set(id, { rev, text });
    return true;
  }

  /** A sparse block event cannot establish whole-document Markdown context on its own. */
  resolve(event: SettledEvent): DocBlockContext | null {
    const { doc_id: docId, rev, block_id: blockId, target_text: blockText } = event;
    const current = this.#documents.get(docId);
    if (!current || rev > current.rev) this.#documents.set(docId, { rev });
    if (current?.rev !== rev || current.text === undefined) return null;
    const span = findUniqueSpan(current.text, blockText);
    return span ? { ...span, docId, rev, blockId, documentText: current.text, blockText } : null;
  }

  forget(docId: string): void {
    this.#documents.delete(docId);
  }
}
