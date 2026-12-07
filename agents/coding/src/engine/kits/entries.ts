import type { StateEntryRecord } from "@duya-ai/protocol";

/**
 * Walks a causal DAG of `StateEntryRecord`s backwards from `fromEntryId` via
 * `parent_id` until `stopAtEntryId` (inclusive) or `limit` entries are collected,
 * returning them in chronological order (oldest -> newest).
 */
export function walkEntryChain(
  entries: ReadonlyArray<StateEntryRecord>,
  fromEntryId: string | null,
  options: { stopAtEntryId?: string | null; limit?: number } = {},
): StateEntryRecord[] {
  const limit =
    options.limit !== undefined && options.limit >= 0
      ? options.limit
      : Number.POSITIVE_INFINITY;
  if (limit === 0 || entries.length === 0) return [];

  const byId = new Map<string, StateEntryRecord>();
  for (const e of entries) {
    byId.set(e.entry_id, e);
  }

  if (!fromEntryId || !byId.has(fromEntryId)) {
    const sliced = sliceActiveEntries(entries, options.stopAtEntryId);
    return Number.isFinite(limit) ? sliced.slice(-limit) : sliced;
  }

  const reversed: StateEntryRecord[] = [];
  const visited = new Set<string>();
  let cursor: string | null = fromEntryId;
  while (cursor && reversed.length < limit) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const rec = byId.get(cursor);
    if (!rec) break;
    reversed.push(rec);
    if (options.stopAtEntryId && rec.entry_id === options.stopAtEntryId) {
      break;
    }
    cursor = rec.parent_id;
  }
  reversed.reverse();
  return reversed;
}

/**
 * Pure slice helper returning entries from `stopAtEntryId` (inclusive) to the end.
 * Imposes zero formatting or compaction-summary semantics.
 */
export function sliceActiveEntries(
  entries: ReadonlyArray<StateEntryRecord>,
  stopAtEntryId?: string | null,
): StateEntryRecord[] {
  if (!stopAtEntryId) return [...entries];
  const idx = entries.findIndex((e) => e.entry_id === stopAtEntryId);
  return idx >= 0 ? entries.slice(idx) : [...entries];
}
