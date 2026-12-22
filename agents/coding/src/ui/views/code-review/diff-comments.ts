import type { Hunk } from "./patch";

export type DiffCommentSide = "next" | "old";

export interface DiffLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface DiffReviewComment {
  readonly id: string;
  readonly filePath: string;
  readonly side: DiffCommentSide;
  readonly startLine: number;
  readonly endLine: number;
  readonly body: string;
  readonly excerpt?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sentAt?: number;
}

const STORAGE_PREFIX = "duya.coding.reviewComments.v1:";

export function orderLineRange(anchorLine: number, focusLine: number): DiffLineRange {
  return {
    startLine: Math.min(anchorLine, focusLine),
    endLine: Math.max(anchorLine, focusLine),
  };
}

/** Walk line-by-line from anchor toward focus and stop before any uncommentable hunk gap. */
export function clampFocusLineToCommentable(
  anchorLine: number,
  focusLine: number,
  commentableLines: ReadonlySet<number>,
): number {
  if (focusLine === anchorLine) return focusLine;
  const step = focusLine > anchorLine ? 1 : -1;
  let reachable = anchorLine;
  for (
    let line = anchorLine + step;
    step > 0 ? line <= focusLine : line >= focusLine;
    line += step
  ) {
    if (!commentableLines.has(line)) break;
    reachable = line;
  }
  return reachable;
}

export function formatLineLabel(
  startLine: number,
  endLine: number,
  side: DiffCommentSide,
  zh: boolean,
): string {
  const base = startLine === endLine ? `L${startLine}` : `L${startLine}–${endLine}`;
  if (side === "old") return zh ? `${base} (旧)` : `${base} (old)`;
  return base;
}

export function extractPatchSideLines(
  hunks: readonly Hunk[],
  side: DiffCommentSide,
): Map<number, string> {
  const lines = new Map<number, string>();
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const number = side === "old" ? line.old : line.next;
      if (number !== undefined && number > 0) {
        lines.set(number, line.content);
      }
    }
  }
  return lines;
}

/** Convert a hunk line-map into a dense 1-indexed array up to the maximum line number seen. */
export function toDenseSideLines(map: ReadonlyMap<number, string>): string[] {
  let max = 0;
  for (const line of map.keys()) {
    if (line > max) max = line;
  }
  const result = new Array<string>(max).fill("");
  for (const [line, content] of map) {
    result[line - 1] = content;
  }
  return result;
}

function remapCommentThroughSideEdit(
  comment: DiffReviewComment,
  oldLines: readonly string[],
  newLines: readonly string[],
): DiffReviewComment {
  if (newLines.length === 0) return comment;
  const shared = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < shared && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < shared - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const suffixStart = oldLines.length - suffix;
  const delta = newLines.length - oldLines.length;
  const mapLine = (line: number): number | null =>
    line <= prefix ? line : line > suffixStart ? line + delta : null;

  const mappedEnd = mapLine(comment.endLine);
  const mappedStart = mapLine(comment.startLine);

  if (mappedEnd !== null && mappedStart !== null) {
    const startLine = Math.max(1, Math.min(mappedStart, mappedEnd));
    const endLine = Math.max(startLine, Math.max(mappedStart, mappedEnd));
    if (startLine === comment.startLine && endLine === comment.endLine) return comment;
    return { ...comment, startLine, endLine };
  }

  // Comment sits inside the edited region: clamp safely within refreshed bounds.
  const endLine = Math.max(1, Math.min(comment.endLine, newLines.length));
  const startLine = Math.max(1, Math.min(comment.startLine, endLine));
  if (startLine === comment.startLine && endLine === comment.endLine) return comment;
  return { ...comment, startLine, endLine };
}

export function remapDiffCommentsThroughPatchChange(
  comments: readonly DiffReviewComment[],
  filePath: string,
  oldLinesBySide: Record<DiffCommentSide, readonly string[]>,
  newLinesBySide: Record<DiffCommentSide, readonly string[]>,
): DiffReviewComment[] {
  let changed = false;
  const next = comments.map((comment) => {
    if (comment.filePath !== filePath) return comment;
    const oldLines = oldLinesBySide[comment.side];
    const newLines = newLinesBySide[comment.side];
    if (oldLines.length === 0 || newLines.length === 0) return comment;
    const remapped = remapCommentThroughSideEdit(comment, oldLines, newLines);
    if (remapped !== comment) changed = true;
    return remapped;
  });
  return changed ? next : [...comments];
}

function escapeExcerptLine(line: string): string {
  return `> ${line}`;
}

export function formatDiffCommentsForAgent(
  comments: readonly DiffReviewComment[],
  locale: string,
): string {
  const zh = locale.toLowerCase().startsWith("zh");
  const sorted = [...comments].sort((a, b) =>
    a.filePath !== b.filePath
      ? a.filePath.localeCompare(b.filePath)
      : a.startLine !== b.startLine
        ? a.startLine - b.startLine
        : a.endLine !== b.endLine
          ? a.endLine - b.endLine
          : a.createdAt - b.createdAt,
  );

  const intro = zh
    ? "请根据以下改动审查批注进行修改："
    : "Please address the following code review comments:";

  const blocks = sorted.map((comment) => {
    const location =
      comment.startLine === comment.endLine
        ? `Line: ${comment.startLine}${comment.side === "old" ? " (removed)" : ""}`
        : `Lines: ${comment.startLine}-${comment.endLine}${comment.side === "old" ? " (removed)" : ""}`;
    const excerptLines = comment.excerpt
      ? comment.excerpt
          .replace(/\r\n|\r/g, "\n")
          .split("\n")
          .slice(0, 3)
          .map(escapeExcerptLine)
      : [];
    return [
      `File: ${comment.filePath}`,
      location,
      ...(excerptLines.length ? ["Excerpt:", ...excerptLines] : []),
      `Comment: ${comment.body.trim()}`,
    ].join("\n");
  });

  return [intro, "", ...blocks.flatMap((block, idx) => (idx === 0 ? [block] : ["", block]))].join("\n");
}

function storageKey(actorId: string, workspace: string): string {
  return `${STORAGE_PREFIX}${actorId}:${workspace}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseComment(raw: unknown): DiffReviewComment | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== "string" || !raw.id) return undefined;
  if (typeof raw.filePath !== "string" || !raw.filePath) return undefined;
  if (raw.side !== "next" && raw.side !== "old") return undefined;
  if (typeof raw.startLine !== "number" || !Number.isInteger(raw.startLine) || raw.startLine < 1) return undefined;
  if (typeof raw.endLine !== "number" || !Number.isInteger(raw.endLine) || raw.endLine < raw.startLine) return undefined;
  if (typeof raw.body !== "string" || raw.body.trim().length === 0) return undefined;
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return undefined;
  if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) return undefined;
  if (raw.excerpt !== undefined && typeof raw.excerpt !== "string") return undefined;
  if (raw.sentAt !== undefined && (typeof raw.sentAt !== "number" || !Number.isFinite(raw.sentAt))) return undefined;
  return {
    id: raw.id,
    filePath: raw.filePath,
    side: raw.side,
    startLine: raw.startLine,
    endLine: raw.endLine,
    body: raw.body,
    ...(raw.excerpt !== undefined ? { excerpt: raw.excerpt } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    ...(raw.sentAt !== undefined ? { sentAt: raw.sentAt } : {}),
  };
}

export function readDiffComments(
  actorId: string,
  workspace: string,
  storage: Pick<Storage, "getItem"> | undefined = typeof localStorage === "undefined" ? undefined : localStorage,
): DiffReviewComment[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(storageKey(actorId, workspace));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: DiffReviewComment[] = [];
    for (const item of parsed) {
      const comment = parseComment(item);
      if (comment) result.push(comment);
    }
    return result;
  } catch {
    return [];
  }
}

export function writeDiffComments(
  actorId: string,
  workspace: string,
  comments: readonly DiffReviewComment[],
  storage: Pick<Storage, "setItem"> | undefined = typeof localStorage === "undefined" ? undefined : localStorage,
): void {
  if (!storage) return;
  try {
    storage.setItem(storageKey(actorId, workspace), JSON.stringify(comments));
  } catch {
    // Ignore storage quota or restricted-context errors.
  }
}
