import type { SessionEvidence } from "@duya-ai/harness-sdk/memory-contract";
import { fields, identifier, prose } from "../model.mts";
import { redactCredentials } from "../redact.mts";

export type EvidenceEntry = { entry_id: string; entry_seq: number; text: string; created_at_ms: number };
export type EvidenceTurn = { turn_id: string; entries: EvidenceEntry[] };
export type EvidenceIdentity = { harness: string; actor: string; scope: string };
const safeSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const MAX_BYTES = 2 * 1024 * 1024;

// Only a Host-installed projection gets to emit completed turns. The authorization
// closure is checked before any transcript read and again just before any export.
export async function readSessionEvidence(identity: EvidenceIdentity, after: number,
  authorized: () => boolean, read: () => Promise<EvidenceTurn[]>): Promise<SessionEvidence | undefined> {
  if (!authorized()) return;
  for (const id of Object.values(identity)) identifier(id, "evidence identity");
  if (!safeSeq(after)) throw new Error("Invalid evidence cursor");
  const source = await read();
  if (!authorized()) return;
  if (source.length > 1000) throw new Error("Too many evidence turns");
  const seen = new Set<string>(), turns = new Set<string>();
  let watermark = after, redactions = 0, bytes = 0;
  const result: SessionEvidence["turns"] = [];
  for (const turn of source) {
    const turnId = identifier(turn.turn_id, "evidence turn");
    if (turns.has(turnId) || !turn.entries.length || turn.entries.length > 1000) throw new Error("Invalid evidence turn");
    turns.add(turnId);
    const entries = turn.entries.map(entry => {
      const entryId = identifier(entry.entry_id, "evidence entry");
      if (seen.has(entryId) || !safeSeq(entry.entry_seq) || entry.entry_seq <= watermark) throw new Error("Invalid evidence sequence");
      seen.add(entryId);
      watermark = entry.entry_seq;
      const sanitized = redactCredentials(prose(entry.text, "evidence", 64 * 1024));
      redactions += sanitized.count;
      const buffer = Buffer.from(sanitized.text);
      let end = Math.min(buffer.length, 3900);
      while (end < buffer.length && (buffer[end]! & 0xc0) === 0x80) end--;
      const text = buffer.subarray(0, end).toString("utf8");
      bytes += Buffer.byteLength(text) + 512;
      if (bytes > MAX_BYTES) throw new Error("Evidence exceeds the export budget");
      return { entry_id: entryId, entry_seq: entry.entry_seq, text };
    });
    result.push({ turn_id: turnId, complete: true, entries });
  }
  if (!result.length || !authorized()) return;
  return { format: "duya.session-evidence/v1", harness_id: identity.harness, actor_id: identity.actor,
    session_id: identity.actor, project_scope: identity.scope, watermark,
    redaction: { policy: "duya-host-redaction-v1", redactions }, turns: result };
}

/** Translate a Host-issued v1 response to the existing extractor input, not to a new data store. */
export function adaptSessionEvidence(scope: string, responses: readonly SessionEvidence[],
  verifiedTimestamp: (actor: string, entry: string, seq: number) => string) {
  identifier(scope, "evidence scope");
  if (responses.length > 10) throw new Error("Too many evidence sessions");
  const seen = new Set<string>();
  const sessions = responses.map(response => {
    const row = fields(response, "session evidence");
    const actor = identifier(response.actor_id, "evidence actor");
    identifier(response.harness_id, "evidence harness");
    if (row.format !== "duya.session-evidence/v1" || response.project_scope !== scope ||
        response.session_id !== actor || seen.has(actor) || response.redaction.policy !== "duya-host-redaction-v1" ||
        !response.turns.length || response.turns.length > 1000) throw new Error("Evidence provenance mismatch");
    seen.add(actor);
    let last = 0;
    const segments = response.turns.map(turn => {
      if (turn.complete !== true || !turn.entries.length || turn.entries.length > 1000) throw new Error("Incomplete evidence turn");
      const entries = turn.entries.map(entry => {
        if (!safeSeq(entry.entry_seq) || entry.entry_seq <= last) throw new Error("Invalid evidence sequence");
        last = entry.entry_seq;
        return { entry_id: identifier(entry.entry_id, "evidence ID"), text: prose(entry.text, "redacted evidence", 4096),
          observed_at: verifiedTimestamp(actor, entry.entry_id, entry.entry_seq) };
      });
      return { segment_id: turn.turn_id, complete: true, turns: [{ turn_id: turn.turn_id, complete: true, entries }] };
    });
    if (last !== response.watermark) throw new Error("Evidence cursor does not match its last entry");
    return { session_id: actor, segments };
  });
  const evidence = { format: "duya.dreaming.coding-export/v1", project_id: scope, sessions };
  if (Buffer.byteLength(JSON.stringify(evidence)) > MAX_BYTES) throw new Error("Combined evidence exceeds the export budget");
  return { evidence, cutoffs: responses.map(response => ({
    sessionId: response.actor_id, upToEntrySeq: response.watermark, segmentIds: response.turns.map(turn => turn.turn_id),
  })) };
}
