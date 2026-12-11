import type { StateEntryRecord } from "@duya-ai/protocol";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A Host-side positive projection. No model drafts, tools, attachments or reasoning. */
export function codingEvidenceProjection() {
  const turns: { turn_id: string; entries: { entry_id: string; entry_seq: number; text: string; created_at_ms: number }[] }[] = [];
  let current: typeof turns[number] | undefined;
  let completed = false;
  let bytes = 0;
  return {
    push(entry: StateEntryRecord) {
      const data = record(entry.data);
      if (data.kind !== entry.kind || typeof data.turnId !== "string") return;
      if (entry.kind === "coding.turn_state") {
        if (data.status === "streaming" && current?.turn_id !== data.turnId) {
          current = { turn_id: data.turnId, entries: [] };
          completed = false;
        } else if (current?.turn_id === data.turnId) {
          if (data.status === "completed") completed = true;
          if (data.status === "failed" || data.status === "cancelled") current = undefined;
        }
        return;
      }
      if (!current || current.turn_id !== data.turnId || !Array.isArray(data.content)) return;
      const final = entry.kind === "conversation.assistant_turn" && completed;
      if (entry.kind !== "conversation.user_msg" && !final) return;
      if (final && data.stopReason !== "end_turn") { current = undefined; return; }
      const text = data.content.map(record).filter(block => block.type === "text" && typeof block.text === "string")
        .map(block => block.text).join("\n");
      if (text.trim()) {
        bytes += Buffer.byteLength(text);
        if (bytes > 1024 * 1024 || current.entries.length >= 1000) throw new Error("Session evidence exceeds the projection budget");
        current.entries.push({ entry_id: entry.entry_id, entry_seq: entry.entry_seq, text, created_at_ms: entry.created_at_ms });
      }
      if (final) {
        if (current.entries.length) turns.push(current);
        current = undefined;
      }
    },
    complete() { return turns; },
  };
}
