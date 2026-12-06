import { compare, digest, logicalId, type Change, type Extracted, type Memory } from "./model.mts";

export function buildDiff(base: Memory[], extracted: Extracted[], tombstones: ReadonlySet<string>): Change[] {
  const current = new Map(base.map(entry => [entry.key, entry]));
  const groups = new Map<string, Extracted[]>();
  for (const draft of extracted) {
    if (tombstones.has(logicalId(draft.key))) continue;
    const group = groups.get(draft.key) ?? [];
    group.push(draft);
    groups.set(draft.key, group);
  }
  const changes: Change[] = [];
  for (const key of [...groups.keys()].sort(compare)) {
    const proposals = groups.get(key)!.sort((a, b) => compare(b.observed_at, a.observed_at) || compare(digest(a), digest(b)));
    const first = proposals[0]!;
    const incoming = { ...first, entry_id: logicalId(key), author_kind: "dream" as const };
    const previous = current.get(key);
    const same = (other: Pick<Memory, "category" | "value">) => other.category === incoming.category && other.value === incoming.value;
    if (previous?.author_kind === "user") {
      for (const draft of proposals) {
        if (previous.category !== draft.category || previous.value !== draft.value) changes.push({
          type: "conflict_needs_review", reason: "user_rule", previous,
          entry: { ...draft, entry_id: incoming.entry_id, author_kind: "dream" },
        });
      }
      continue;
    }
    if (previous?.reflection) {
      if (!same(previous)) changes.push({type:"conflict_needs_review",reason:"contradictory_evidence",previous,entry:incoming});
      continue;
    }
    if (previous && previous.observed_at! > incoming.observed_at) continue;
    const tie = proposals.find(draft => draft.observed_at === first.observed_at && !same(draft));
    if (tie) {
      changes.push({ type: "conflict_needs_review", reason: "contradictory_evidence", previous: previous ?? incoming,
        entry: { ...tie, entry_id: incoming.entry_id, author_kind: "dream" } });
      continue;
    }
    if (!previous) changes.push({ type: "add", entry: incoming });
    else if (!same(previous) && previous.observed_at === incoming.observed_at) {
      changes.push({ type: "conflict_needs_review", reason: "contradictory_evidence", previous, entry: incoming });
    } else if (!same(previous) || previous.observed_at! < incoming.observed_at) {
      changes.push({ type: "supersede", previous, entry: incoming });
    }
  }
  return changes;
}
