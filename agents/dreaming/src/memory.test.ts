import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DeterministicExtractor, runExtractor, splitWindows } from "./extract.mts";
import { parseInput, type Review, type SourceRef } from "./model.mts";
import { MemoryStore } from "./store.mts";

const project_id = "duya-fixture";
function fixture(name: string) {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8"));
}
const input = (...names: string[]) => ({
  format: "duya.dreaming.synthetic/v1", project_id, sessions: names.flatMap(name => fixture(name).sessions),
});
const ref = (session_id: string, entry_id: string): SourceRef => ({ session_id, entry_id });

describe("task windows", () => {
  it("keeps short tasks intact, splits oversized ones only between complete turns, rejects a single oversized turn", () => {
    const parsed = parseInput(input("pitfall", "convention"));
    const whole = splitWindows(parsed);
    expect(whole.map(w => [w.session_id, w.turns.length])).toEqual([["convention", 1], ["pitfall", 2]]);
    const limit = Math.max(...whole.flatMap(w => w.turns.map(turn => Buffer.byteLength(JSON.stringify({ ...w, turns: [turn] })))));
    const split = splitWindows(parsed, limit);
    expect(split.map(w => w.turns.length)).toEqual([1, 1, 1]);
    expect(split.filter(w => w.session_id === "pitfall").flatMap(w => w.turns)).toEqual(whole[1].turns);
    expect(() => splitWindows(parsed, 8)).toThrow(/Complete turn exceeds/);
    const partial = input("pitfall");
    partial.sessions[0].segments[0].turns[0].complete = false;
    expect(() => parseInput(partial)).toThrow(/Turns must be complete/);
  });

  it("enforces direct-evidence membership and captures all visible inputs", () => {
    const window = splitWindows(parseInput(input("pitfall")))[0];
    const base = new DeterministicExtractor();
    const [draft] = runExtractor(base, window);
    expect(draft.evidence_refs).toEqual([ref("pitfall", "finding")]);
    expect(draft.input_refs).toEqual([ref("pitfall", "finding"), ref("pitfall", "context")]);
    expect(() => runExtractor({ version: "invalid", extract: w => base.extract(w).map(d => ({
      ...d, evidence_refs: [ref("unseen", "outside")],
    })) }, window)).toThrow(/outside its input window/);
  });
});

describe("durable memory rules", () => {
  let dir: string, path: string, store: MemoryStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "duya-dreaming-test-"));
    path = join(dir, "memory.db");
    store = new MemoryStore(path, project_id);
  });
  afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  it("hits cache for identical windows; a no-op publication creates no version", () => {
    const extractor = new DeterministicExtractor();
    const spy = vi.spyOn(extractor, "extract");
    const start = store.prepare(input("convention", "pitfall"), extractor);
    expect(start.stats).toMatchObject({ extraction_runs: 2, extraction_hits: 0 });
    expect(store.prepare(input("pitfall", "convention"), extractor).stats).toMatchObject({
      extraction_runs: 0, extraction_hits: 2, diff_hit: true,
    });
    expect(store.publish(start)).toEqual({ version_id: 1, published: true });
    const again = store.prepare(input("pitfall", "convention"), extractor);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(again.stats).toMatchObject({ extraction_runs: 0, extraction_hits: 2, diff_hit: false });
    expect(again.changes).toEqual([]);
    expect(store.publish(again)).toEqual({ version_id: 1, published: false });
    const other = store.prepare(input("pitfall", "convention"), {
      version: "changed/v2", extract: window => extractor.extract(window),
    });
    expect(other.stats.extraction_runs).toBe(2);
    const raw = new DatabaseSync(path);
    try {
      expect(raw.prepare("SELECT COUNT(*) AS n FROM versions").get()?.n).toBe(2);
      expect(raw.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
      expect(raw.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    } finally { raw.close(); }
  });

  it("revokes uncited input, filters old reads, evicts only affected cache, and re-extracts clean inputs", () => {
    const source = input("pitfall", "convention");
    const before = store.prepare(source);
    const old = store.publish(before).version_id;
    expect(store.show(old).entries).toHaveLength(2);
    const context = ref("pitfall", "context");
    expect(store.revokeSource(context).revocation_epoch).toBe(1);
    expect(store.revokeSource(context).revocation_epoch).toBe(1);
    for (const shown of [store.show(old), store.show()]) {
      expect(shown.entries.map(entry => entry.key)).toEqual(["releases.checks"]);
    }
    const raw = new DatabaseSync(path);
    try { expect(raw.prepare("SELECT COUNT(*) AS n FROM extracts").get()?.n).toBe(1); }
    finally { raw.close(); }
    const clean = store.prepare(source);
    expect(clean.stats).toMatchObject({ extraction_hits: 1, extraction_runs: 1 });
    expect(clean.changes).toHaveLength(1);
    expect(clean.changes[0].entry.input_refs).toEqual([ref("pitfall", "finding")]);
    expect(store.publish(clean)).toEqual({ version_id: 2, published: true });
    expect(store.show().entries).toHaveLength(2);
    expect(store.show(old).entries).toHaveLength(1);
    store.revokeSource(ref("pitfall", "finding"));
    expect(store.prepare(source).stats).toMatchObject({ extraction_hits: 1, extraction_runs: 0, skipped_revoked_windows: 1 });
  });

  it("does not resurrect a tombstoned memory on historical read, rollback, or new extraction", () => {
    const old = store.publish(store.prepare(input("pitfall", "status-before"))).version_id;
    store.publish(store.prepare(input("status-after")));
    const target = store.show(old).entries.find(entry => entry.key === "podman.socket")!;
    expect(store.revokeEntry(target.entry_id).revocation_epoch).toBe(1);
    expect(store.show(old).entries.some(entry => entry.entry_id === target.entry_id)).toBe(false);
    expect(store.rollback(old).published).toBe(true);
    expect(store.show().entries.map(entry => entry.value)).toEqual(["Docker not tested yet."]);
    expect(store.prepare(input("pitfall"), { version: "reextract", extract: window => new DeterministicExtractor().extract(window) }).changes).toEqual([]);
  });

  it("rejects approvals stale by head or by revocation even when head did not move", () => {
    const before = store.prepare(input("convention"));
    const other = new MemoryStore(path, project_id);
    try { other.setRule("releases.checks", "Human rule."); }
    finally { other.close(); }
    expect(() => store.publish(before)).toThrow(expect.objectContaining({ code: "STALE_REVIEW" }));
    expect(store.show().entries[0].value).toBe("Human rule.");
    const pending = store.prepare(input("pitfall"));
    store.revokeSource(ref("unrelated", "record"));
    expect(store.prepare(input("pitfall")).stats).toMatchObject({ extraction_hits: 1, extraction_runs: 0, diff_hit: false });
    expect(store.show().head_version).toBe(pending.base_version);
    expect(() => store.review(pending.candidate_id)).toThrow(expect.objectContaining({ code: "STALE_REVIEW" }));
    expect(() => store.publish(pending)).toThrow(expect.objectContaining({ code: "STALE_REVIEW" }));
  });

  it("replays an exact receipt after reopen, but rejects a modified approval", () => {
    const pending = store.prepare(input("status-before"));
    expect(() => store.publish({ ...pending, candidate_digest: "wrong" })).toThrow(expect.objectContaining({ code: "REVIEW_MISMATCH" }));
    const receipt = store.publish(pending);
    const other = new MemoryStore(path, project_id);
    try {
      expect(other.publish(pending)).toEqual(receipt);
      other.revokeSource(ref("status-before", "status"));
      expect(other.publish(pending)).toEqual(receipt);
      expect(other.show().entries).toEqual([]);
      expect(other.show().head_version).toBe(1);
    } finally { other.close(); }
  });

  it("keeps user rules authoritative and nevertheless supersedes time-sensitive dream entries", () => {
    const mixed = input("rule-conflict", "status-before");
    store.setRule("releases.checks", "Do not skip the smoke test.");
    const approve: Review = store.prepare(mixed);
    // A reviewed proposal may report a conflict and still publish independent accepted facts.
    expect(store.review(approve.candidate_id).changes.map(change => change.type)).toEqual(["add", "conflict_needs_review"]);
    store.publish(approve);
    const fresh = store.prepare(input("status-after"));
    expect(fresh.changes).toMatchObject([{ type: "supersede", previous: { value: "Docker not tested yet." } }]);
    store.publish(fresh);
    expect(store.show().entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ author_kind: "user", value: "Do not skip the smoke test." }),
      expect.objectContaining({ author_kind: "dream", value: "Docker integration acceptance passed." }),
    ]));
    expect(store.prepare(input("status-before")).changes).toEqual([]);
    store.setRule("releases.checks", "Updated human rule.");
    store.rollback(1);
    expect(store.show().entries).toMatchObject([{ author_kind: "user", value: "Updated human rule." }]);
  });

  it("rejects cross-project inputs and mutable identifiers", () => {
    expect(() => new MemoryStore(path, "other")).toThrow(expect.objectContaining({ code: "PROJECT_MISMATCH" }));
    expect(() => store.prepare({ ...input("pitfall"), project_id: "other" })).toThrow(expect.objectContaining({ code: "PROJECT_MISMATCH" }));
    const source = input("pitfall");
    store.prepare(source);
    source.sessions[0].segments[0].turns[0].entries[0].text = "Changed underneath the same ID";
    expect(() => store.prepare(source)).toThrow(/reused with different content/);
  });
});
