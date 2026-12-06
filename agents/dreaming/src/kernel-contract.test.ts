import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DeterministicExtractor, runExtractor, windowDigest } from "./extract.mts";
import { acceptEntries, CANDIDATE_KIND, decodeSnapshot, RESULT_ENTRIES, runKey, sealResult, snapshotFor, validateResult } from "./kernel-contract.mts";
import { MemoryStore } from "./store.mts";

const input = JSON.parse(readFileSync(new URL("../fixtures/pitfall.json", import.meta.url), "utf8"));
const extractor = new DeterministicExtractor();
function withStore<T>(work: (db: MemoryStore, path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "dmb-unit-"));
  const path = join(dir, "memory.sqlite");
  const store = new MemoryStore(path, input.project_id);
  try { return work(store, path); }
  finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

describe("Dreaming Kernel contracts without a socket", () => {
  it("round-trips normalized snapshots and validates bounded result provenance and attribution", () => withStore(store => {
    const snapshot = snapshotFor(store.plan(input, extractor.version));
    expect(decodeSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    const window = snapshot.windows[0]!;
    const key = runKey(snapshot);
    const draft = runExtractor(extractor, window)[0]!;
    const results = [{ window_digest: windowDigest(window), drafts: [draft] }];
    const data = sealResult(key, results);
    const entry = { kind: CANDIDATE_KIND, data };
    expect(acceptEntries("TERMINATED", [entry], key, snapshot.windows)).toEqual(results);
    expect(() => acceptEntries("ACTIVE", [entry], key, snapshot.windows)).toThrow(/terminate/);
    expect(() => acceptEntries("TERMINATED", [entry, entry], key, snapshot.windows)).toThrow(/exactly one/);
    expect(() => acceptEntries("TERMINATED", [], key, snapshot.windows)).toThrow(/exactly one/);
    expect(() => validateResult({ ...data, run_key: "other" }, key, snapshot.windows)).toThrow(/belong/);
    expect(() => validateResult(sealResult(key, [{ ...results[0]!, drafts: [{ ...draft, input_refs: draft.evidence_refs }] }]),
      key, snapshot.windows)).toThrow(/lineage/);
    expect(() => validateResult(sealResult(key, [{ ...results[0]!, drafts: [{ ...draft, evidence_refs: [{ session_id: "other", entry_id: "entry" }] }] }]),
      key, snapshot.windows)).toThrow(/evidence/);
  }));

  it("applies independent byte and item limits on both sides", () => withStore(store => {
    const snapshot = snapshotFor(store.plan(input, extractor.version));
    const w = snapshot.windows[0]!;
    const draft = runExtractor(extractor, w)[0]!;
    const key = runKey(snapshot);
    for (const [drafts, limit] of [
      [[{ ...draft, value: "x".repeat(70_000) }], /byte limit/],
      [Array.from({ length: RESULT_ENTRIES + 1 }, () => ({ ...draft })), /entry limit/],
    ] as const) {
      const results = [{ window_digest: windowDigest(w), drafts: [...drafts] }];
      expect(() => sealResult(key, results)).toThrow(limit);
      expect(() => validateResult({ format: CANDIDATE_KIND, run_key: key, results }, key, snapshot.windows)).toThrow(limit);
    }
    expect(store.show().head_version).toBe(0);
  }));

  it("does not hold the SQLite write lock during extraction; re-diffs on current head", () => withStore((store, path) => {
    const review = store.prepare(input, { version: "reentrant/v1", extract(window) {
      const other = new MemoryStore(path, input.project_id);
      try { other.setRule("podman.socket", "User rule"); }
      finally { other.close(); }
      return extractor.extract(window);
    } });
    expect(review.base_version).toBe(1);
    expect(review.changes[0]?.type).toBe("conflict_needs_review");
    expect(store.publish(review).published).toBe(false);
  }));

  it("does not cache or stage a result after a source revocation races extraction", () => withStore(store => {
    expect(() => store.prepare(input, { version: "reentrant/v1", extract(window) {
      store.revokeSource({ session_id: "pitfall", entry_id: "context" });
      return extractor.extract(window);
    } })).toThrow(/Sources changed/);
    const candidate = store.prepare(input);
    expect(candidate.stats.extraction_hits).toBe(0);
    expect(candidate.changes[0]?.entry.input_refs).toEqual([{ session_id: "pitfall", entry_id: "finding" }]);
  }));

  it("makes intent reservation unique and transitions compare-and-set", () => withStore((store, path) => {
    const other = new MemoryStore(path, input.project_id);
    try {
      expect(store.reserveRun("key", "/a.sock", 123).fresh).toBe(true);
      expect(other.reserveRun("key", "/a.sock", 456)).toMatchObject({ fresh: false, run: { owner_pid: 123 } });
      expect(() => other.reserveRun("key", "/b.sock", 456)).toThrow(/different Kernel/);
      expect(store.advanceRun("key", "PREPARING", "SPAWNED", { actorId: "act_a" }).actor_id).toBe("act_a");
      expect(other.advanceRun("key", "PREPARING", "SPAWNED", { actorId: "act_b" }).actor_id).toBe("act_a");
      expect(other.advanceRun("key", "SPAWNED", "DISPATCHED").status).toBe("DISPATCHED");
    } finally { other.close(); }
  }));
});
