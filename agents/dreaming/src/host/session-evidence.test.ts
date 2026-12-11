import { expect, test, vi } from "vitest";
import { adaptSessionEvidence, readSessionEvidence } from "./session-evidence.mts";

const identity = { harness: "example-research-harness", actor: "actor-1", scope: "workspace-1" };
const source = { turn_id: "turn-1", entries: [{ entry_id: "entry-1", entry_seq: 4, created_at_ms: 1760000000000,
  text: "Keep the projection reproducible. TOKEN=synthetic-not-a-real-token" }] };

test("independently denies export without even reading the transcript and drops in-flight data after revocation", async () => {
  const read = vi.fn(async () => [source]);
  await expect(readSessionEvidence(identity, 0, () => false, read)).resolves.toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  let current = true;
  await expect(readSessionEvidence(identity, 0, () => current, async () => {
    current = false;
    return [source];
  })).resolves.toBeUndefined();
});

test("a host projection from a non-Coding harness is redacted, preserves IDs and increments the existing cursor", async () => {
  const item = (await readSessionEvidence(identity, 3, () => true, async () => [source]))!;
  expect(item).toMatchObject({ harness_id: identity.harness, watermark: 4, redaction: { redactions: 1 } });
  expect(JSON.stringify(item)).not.toContain("synthetic-not");
  const { evidence, cutoffs } = adaptSessionEvidence(identity.scope, [item], (actor, entry, seq) => {
    expect([actor, entry, seq]).toEqual(["actor-1", "entry-1", 4]);
    return new Date(source.entries[0]!.created_at_ms).toISOString();
  });
  expect(evidence.sessions[0]?.segments[0]?.turns[0]?.entries[0]?.text).toMatch(/\[REDACTED\]/);
  expect(cutoffs).toEqual([{ sessionId: "actor-1", upToEntrySeq: 4, segmentIds: ["turn-1"] }]);
  await expect(readSessionEvidence(identity, 4, () => true, async () => [source])).rejects.toThrow("sequence");
  expect(() => adaptSessionEvidence("workspace-2", [item], () => "")).toThrow("provenance");
});

test("rejects a substituted actor, duplicated response, and watermarks without real evidence", async () => {
  const item = (await readSessionEvidence(identity, 0, () => true, async () => [source]))!;
  expect(() => adaptSessionEvidence(identity.scope, [{ ...item, session_id: "other" }], () => "")).toThrow("provenance");
  expect(() => adaptSessionEvidence(identity.scope, [item, item], () => "")).toThrow("provenance");
  expect(() => adaptSessionEvidence(identity.scope, [{ ...item, watermark: 5 }], () => "")).toThrow("cursor");
});
