import type { ChangeDesc, EditorState, Text } from "@codemirror/state";
import { writingBlockAt } from "./writing-blocks.js";

export function reviewChange(previous: string, current: string) {
  let from = 0;
  while (from < previous.length && from < current.length && previous[from] === current[from]) from++;
  let oldEnd = previous.length;
  let newEnd = current.length;
  while (oldEnd > from && newEnd > from && previous[oldEnd - 1] === current[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return { from, removed: previous.slice(from, oldEnd), inserted: current.slice(from, newEnd) };
}

/** Keep baselines attached to text, not line numbers, as the author edits above them. */
export function moveReviewCheckpoints(
  previous: Text, current: EditorState, changes: ChangeDesc, checkpoints: ReadonlyMap<number, string>, seed: boolean,
): Map<number, string> {
  if (!checkpoints.size && !seed) return new Map();
  const source = new Map(checkpoints);
  if (seed) changes.iterChangedRanges((from, to) => {
    for (const position of [from, to]) {
      const block = writingBlockAt(previous, position);
      if (block && !source.has(block.from)) source.set(block.from, previous.sliceString(block.from, block.to));
    }
  });
  const result = new Map<number, string>();
  const colliding = new Set<number>();
  const deletions: Array<[number, number]> = [];
  let firstChange = previous.length;
  changes.iterChangedRanges((from, to, newFrom, newTo) => {
    firstChange = Math.min(firstChange, from);
    if (to > from && newFrom === newTo) deletions.push([from, to]);
  });
  for (const [position, text] of source) {
    // Leave paragraphs well before the edit alone; nearby edits can still split or join blocks.
    const end = position + text.length;
    if (text.length && end + 2 < firstChange) {
      result.set(position, text);
      continue;
    }
    if (deletions.some(([from, to]) => from <= position && to >= end)) continue;
    const block = writingBlockAt(current.doc, changes.mapPos(position, 1), current);
    if (!block || colliding.has(block.from)) continue;
    if (result.has(block.from)) {
      result.delete(block.from);
      colliding.add(block.from);
    } else result.set(block.from, text);
  }
  if (seed) changes.iterChangedRanges((_from, _to, newFrom, newTo) => {
    if (newTo <= newFrom) return;
    for (const position of [newFrom, newTo]) {
      const block = writingBlockAt(current.doc, position, current);
      if (block && !result.has(block.from)) result.set(block.from, "");
    }
  });
  return result;
}
