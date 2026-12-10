import type { StateEntryRecord } from "@duya-ai/protocol";
import type { CodingCompactionEntry } from "../../protocol.js";

type RecallHint = NonNullable<CodingCompactionEntry["recallHints"]>[number];
const MAX_HINTS = 6;

/** Number only readable text entries owned by this Actor; never labels foreign ones or tool output. */
export function labelRecallSources(folded: readonly StateEntryRecord[], actorId: string, isReadable?: (entry: StateEntryRecord) => boolean): Map<string, number> {
  const labels = new Map<string, number>();
  for (const entry of folded) {
    if (entry.actor_id !== actorId || (isReadable && !isReadable(entry)) ||
        (entry.kind !== "conversation.user_msg" && entry.kind !== "conversation.assistant_turn")) continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || data.kind !== entry.kind ||
        !Array.isArray(data.content) || !data.content.some(block => block && typeof block === "object" &&
          !Array.isArray(block) && block.type === "text" && typeof block.text === "string" && block.text.trim())) continue;
    labels.set(entry.entry_id, labels.size + 1);
  }
  return labels;
}

/** Model hints are optional. Discard any unrecognized line instead of copying model-chosen IDs. */
export function parseRecallHints(text: string, sources: ReadonlyMap<number, string>): { summary: string; hints: RecallHint[] } {
  const kept: string[] = [];
  const hints: RecallHint[] = [];
  for (const line of text.split("\n")) {
    if (!/^\s*RECALL\b/u.test(line)) { kept.push(line); continue; }
    if (hints.length >= MAX_HINTS || line.length > 600) continue;
    const match = /^\s*RECALL ([1-9]\d{0,8}) (\{.*\})\s*$/u.exec(line);
    if (!match) continue;
    const entryId = sources.get(Number(match[1]));
    if (!entryId || hints.some(hint => hint.entryId === entryId)) continue;
    let value: unknown;
    try { value = JSON.parse(match[2]!); } catch { continue; }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const { topic, keywords } = value as Record<string, unknown>;
    const safe = (part: unknown, max: number): part is string =>
      typeof part === "string" && part === part.trim() && part.length > 0 &&
      part.length <= max && !/[\u0000-\u001f\u007f<>]/u.test(part);
    if (!safe(topic, 100) || !Array.isArray(keywords) || keywords.length < 2 || keywords.length > 4 ||
        !keywords.every(word => safe(word, 64))) continue;
    hints.push({ entryId, topic, keywords: [...new Set(keywords as string[])] });
    if (hints.at(-1)!.keywords.length < 2) hints.pop();
  }
  return { summary: kept.join("\n").trim(), hints };
}

export function mergeRecallHints(prior: readonly RecallHint[], latest: readonly RecallHint[]): RecallHint[] {
  const seen = new Set<string>();
  return [...latest, ...prior].filter(item => {
    if (seen.has(item.entryId)) return false;
    seen.add(item.entryId);
    return true;
  }).slice(0, MAX_HINTS);
}
