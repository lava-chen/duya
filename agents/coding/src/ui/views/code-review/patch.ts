export type Line = { type: "context" | "add" | "remove"; content: string; old?: number; next?: number };
export type Hunk = { head: string; oldStart: number; nextStart: number; oldEnd: number; nextEnd: number; lines: Line[] };
export type LinePair = { old?: Line; next?: Line };

export function parsePatch(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | undefined;
  let old = 0, next = 0;
  for (const raw of patch.split("\n")) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (match) {
      old = Number(match[1]);
      next = Number(match[3]);
      current = { head: raw, oldStart: old, nextStart: next, oldEnd: old + Number(match[2] ?? 1),
        nextEnd: next + Number(match[4] ?? 1), lines: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    const content = raw.slice(1);
    if (raw[0] === "-") current.lines.push({ type: "remove", old: old++, content });
    else if (raw[0] === "+") current.lines.push({ type: "add", next: next++, content });
    else if (raw[0] === " ") current.lines.push({ type: "context", old: old++, next: next++, content });
  }
  // Some compatible providers stream only line markers, with no range metadata.
  if (!hunks.length && /^[+-]/.test(patch)) {
    const lines = patch.split("\n").flatMap<Line>(line => line.startsWith("+") && !line.startsWith("+++ ")
      ? [{ type: "add", content: line.slice(1) }]
      : line.startsWith("-") && !line.startsWith("--- ") ? [{ type: "remove", content: line.slice(1) }] : []);
    if (lines.length) hunks.push({ head: "", oldStart: 0, nextStart: 0, oldEnd: 0, nextEnd: 0, lines });
  }
  return hunks;
}

export function pairLines(lines: readonly Line[]): LinePair[] {
  const result: LinePair[] = [];
  let removed: Line[] = [];
  let added: Line[] = [];
  const flush = () => {
    const length = Math.max(removed.length, added.length);
    for (let i = 0; i < length; i++) result.push({ old: removed[i], next: added[i] });
    removed = []; added = [];
  };
  for (const line of lines) {
    if (line.type === "context") { flush(); result.push({ old: line, next: line }); }
    else if (line.type === "remove") {
      if (added.length) flush();
      removed.push(line);
    } else added.push(line);
  }
  flush();
  return result;
}

/** Mark the smallest differing span without changing or interpreting file text. */
export function changedSpan(text: string, other: string) {
  let start = 0, end = 0;
  const limit = Math.min(text.length, other.length);
  while (start < limit && text[start] === other[start]) start++;
  while (end < limit - start && text[text.length - end - 1] === other[other.length - end - 1]) end++;
  return [text.slice(0, start), text.slice(start, text.length - end), text.slice(text.length - end)] as const;
}
