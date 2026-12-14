import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryStore } from "../store.mts";
import { createReflectionSession, reflect } from "../reflection.mts";
import { digest, refKey } from "../model.mts";
import { checkAutoDream, type AutoDreamHost } from "./scheduler.mts";
import { AUTO_LEASE_MS, destinationApproval, parseAutoDreamPolicy, type ModelDestination } from "./policy.mts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const evidence = {
  format: "duya.dreaming.coding-export/v1", project_id: "demo",
  sessions: [{ session_id: "session", segments: [{ segment_id: "turn", complete: true,
    turns: [{ turn_id: "turn", complete: true, entries: [{ entry_id: "entry", text: "Use pytest for the isolated suite.", observed_at: "2026-12-06T00:00:00.000Z" }] }],
  }] }],
};
const cutoffs = [{ sessionId: "session", upToEntrySeq: 4, segmentIds: ["turn"] }];
const ref = { session_id: "session", entry_id: "entry" };
const claims = [{ kind: "note", key: "testing.tools", category: "convention", value: "Use pytest for the isolated suite.",
  evidence: [{ ...ref, quote: "Use pytest for the isolated suite." }], related_keys: [], checks: null }];
const policy = parseAutoDreamPolicy({ enabled: true, model_profile: "reflect", min_new_sessions: 1, min_interval_hours: 0 });
const route = { profile: "reflect", provider: "openai-compatible", model: "fixture", endpoint: "https://inference.example/v1",
  localService: null };
const create = () => {
  const dir = mkdtempSync(join(tmpdir(), "duya-auto-test-"));
  dirs.push(dir);
  const database = join(dir, "memory.sqlite");
  const store = new MemoryStore(database, "demo");
  return { store, database };
};

function options(store: MemoryStore) {
  return { policy, policyDigest: digest(policy), now: Date.now(), socket: "/fixture.sock",
    plan: store.planCodingEvidence(evidence), cutoffs, baseline: store.reflectionBaseline(), after: store.autoDream.watermarks(),
    authorized: () => true };
}

it("short circuits disabled, unauthorized and occupied routes before exporting evidence", async () => {
  const { store } = create();
  let destination: ModelDestination = route;
  const model = vi.fn(async () => ({ destination, current: () => true, available: true }));
  const foregroundBusy = vi.fn(async () => false);
  const mountModel = vi.fn();
  const collect = vi.fn(async () => ({ evidence, cutoffs: [] }));
  const host = { client: {} as AutoDreamHost["client"], socket: "/fixture.sock", policyCurrent: () => true, model,
    foregroundBusy, export: collect, cleanup: vi.fn(), mountModel, bundle: vi.fn() } satisfies AutoDreamHost;
  try {
    await expect(checkAutoDream(store, parseAutoDreamPolicy(undefined), host, { run: true })).resolves.toMatchObject({ reason: "disabled" });
    expect(model).not.toHaveBeenCalled();
    await expect(checkAutoDream(store, policy, host, { run: true, explicit: true })).resolves.toMatchObject({ reason: "egress_not_approved" });
    const approved = { ...policy, egress: "approved_destination" as const, approval: destinationApproval("demo", route) };
    destination = { ...route, endpoint: "https://changed.example/v1" };
    await expect(checkAutoDream(store, approved, host, { run: true, explicit: true })).resolves.toMatchObject({ reason: "egress_not_approved" });
    destination = { ...route, localService: "managed" };
    foregroundBusy.mockResolvedValueOnce(true);
    await expect(checkAutoDream(store, policy, host, { run: true, explicit: true })).resolves.toMatchObject({ reason: "foreground_busy" });
    expect(collect).not.toHaveBeenCalled();
    await expect(checkAutoDream(store, policy, host, { run: true, explicit: true })).resolves.toMatchObject({ reason: "no_increment" });
    expect(mountModel).not.toHaveBeenCalled();
  } finally { store.close(); }
});

it("defers materialization until receipt and advances consumption only after a review decision", () => {
  const { store } = create();
  try {
    const args = options(store);
    const lease = store.autoDream.claim(args)!;
    store.autoDream.assign(lease, "actor-1", Date.now());
    const propose = (commit: boolean) => store.stageReflection(args.plan, 0, claims, new Set([refKey(ref)]), new Set(),
      undefined, { lease, authorized: () => true, commit });
    const draft = propose(false);
    expect(() => store.review(draft.candidate_id)).toThrow("Unknown candidate");
    expect(store.show().head_version).toBe(0);
    expect(store.autoDream.watermarks().size).toBe(0);
    expect(propose(true)).toEqual(draft);
    expect(store.autoDream.status(Date.now(), policy).pending_candidate_id).toBe(draft.candidate_id);
    expect(store.autoDream.claim(options(store))).toBeUndefined();
    expect(store.autoDream.watermarks().size).toBe(0);
    expect(store.publish(draft).published).toBe(true);
    expect(store.show().head_version).toBe(1);
    expect(store.autoDream.watermarks().get("session")).toBe(4);
    expect(store.autoDream.status(Date.now(), policy).pending_candidate_id).toBeNull();
  } finally { store.close(); }
});

it("offers the automatic actor one bounded old topic and stages a supported update under the same lease", async () => {
  const { store } = create();
  try {
    const old = { ...ref, session_id: "older", quote: "Use unittest for the isolated suite." };
    const priorInput = { format: "duya.dreaming.synthetic/v1", project_id: "demo",
      sessions: [{ session_id: old.session_id, segments: [{ segment_id: "old", complete: true,
        turns: [{ turn_id: "old", complete: true, entries: [{ entry_id: old.entry_id, text: old.quote }] }] }] }] };
    const replies = [{ action: "read", ...old }, { action: "finish", claims: [
      { ...claims[0]!, value: old.quote, evidence: [old] },
    ] }];
    store.publish(await reflect(store, priorInput, async () => replies.shift()));
    const args = options(store);
    const lease = store.autoDream.claim(args)!;
    store.autoDream.assign(lease, "actor-1", Date.now());
    const session = createReflectionSession(store, undefined, { key: lease.key, goal: "Audit", profile: "reflect" },
      args.plan, { lease, authorized: () => true });
    expect(session.step({ action: "start", job_key: lease.key })).toMatchObject({
      maintenance: { topic: "testing", note_keys: ["testing.tools"] },
      evidence_refs: [ref],
    });
    const [prior] = session.step({ action: "notes", query: "testing.tools" }) as { key: string; target_digest: string }[];
    expect(session.step({ action: "read", ...old })).toBeNull(); // No reopening older transcript data.
    session.step({ action: "read", ...ref });
    session.step({ action: "finish", claims: [{ ...claims[0]!, kind: "correct",
      checks: { target_key: prior!.key, target_digest: prior!.target_digest } }] });
    const draft = session.commit();
    expect(store.show().entries[0]?.value).toBe(old.quote);
    expect(store.review(draft.candidate_id).changes[0]).toMatchObject({ type: "supersede" });
    store.publish(draft);
    expect(store.show().entries[0]?.value).toBe(claims[0]!.value);
  } finally { store.close(); }
});

it("fences expired and revoked workers and retains unconsumed evidence for a new run", () => {
  const { store } = create();
  try {
    const args = options(store);
    const old = store.autoDream.claim(args)!;
    store.autoDream.assign(old, "old-worker", args.now);
    const later = args.now + AUTO_LEASE_MS + 1;
    expect(store.autoDream.reclaim(later)).toEqual([{ run_key: old.key, actor_id: "old-worker" }]);
    expect(store.autoDream.renew(old, later)).toBe(false);
    const stage = (lease: typeof old) => store.stageReflection(args.plan, 0, claims, new Set([refKey(ref)]),
      new Set(), undefined, { lease, authorized: () => true, commit: true });
    expect(() => stage(old)).toThrow(/lease/);
    store.autoDream.released(old.key);
    const next = store.autoDream.claim({ ...options(store), now: later + 3600_000 })!;
    expect(next.key).not.toBe(old.key);
    store.autoDream.assign(next, "new-worker", later);
    store.revokeSource(ref);
    expect(() => stage(next)).toThrow(/base changed/);
    expect(store.autoDream.watermarks().size).toBe(0);
  } finally { store.close(); }
});

it("closes rejected candidates and keeps an invalidated candidate from consuming its inputs", () => {
  for (const reject of [true, false]) {
    const { store } = create();
    try {
      const args = options(store);
      const lease = store.autoDream.claim(args)!;
      store.autoDream.assign(lease, "worker", Date.now());
      const result = store.stageReflection(args.plan, 0, claims, new Set([refKey(ref)]), new Set(), undefined,
        { lease, authorized: () => true, commit: true });
      if (reject) store.autoDream.reject(result.candidate_id);
      else store.setRule("test.rule", "Reference the checked-in fixture.");
      expect(store.autoDream.status(Date.now(), policy).pending_candidate_id).toBeNull();
      expect(() => store.publish(result)).toThrow(/rejected|Memory changed/);
      expect(store.autoDream.watermarks().get("session")).toBe(reject ? 4 : undefined);
    } finally { store.close(); }
  }
});

it("retains extraction hits after a failed reflection without recording consumption", () => {
  const { store } = create();
  try {
    const args = options(store);
    const first = store.autoDream.claim(args)!;
    store.cacheCodingEvidence(args.plan, first);
    store.autoDream.fail(first, Date.now(), false);
    expect(store.planCodingEvidence(evidence).windows.every(window => window.hit)).toBe(true);
    expect(store.autoDream.watermarks().size).toBe(0);
    expect(store.autoDream.status(Date.now(), policy)).toMatchObject({ last_success_ms: null, last_outcome: { outcome: "failed" } });
    const next = store.autoDream.claim({ ...options(store), now: Date.now() + 600_000 });
    expect(next?.key).not.toBe(first.key);
    expect(next).toBeDefined();
  } finally { store.close(); }
});

it("releases review backpressure when a candidate expires without consuming the batch", () => {
  const { store } = create();
  try {
    const args = options(store);
    const lease = store.autoDream.claim(args)!;
    store.autoDream.assign(lease, "expirable-worker", Date.now());
    const candidate = store.stageReflection(args.plan, 0, claims, new Set([refKey(ref)]), new Set(),
      undefined, { lease, authorized: () => true, commit: true });
    const afterExpiry = Date.now() + policy.candidateTtlMs + 1;
    expect(store.autoDream.status(afterExpiry, policy).pending_candidate_id).toBeNull();
    expect(store.autoDream.reviewClosed(candidate.candidate_id, afterExpiry)).toBe(true);
    expect(store.autoDream.watermarks().size).toBe(0);
  } finally { store.close(); }
});

it("records a single automatic scan across separate connections inside the cooldown", () => {
  const { store, database } = create();
  const other = new MemoryStore(database, "demo");
  try {
    const now = Date.now();
    expect(store.autoDream.beginScan(now, policy, false)).toBeUndefined();
    expect(other.autoDream.beginScan(now, policy, false)).toMatchObject({ reason: "scan_cooldown" });
    expect(other.autoDream.beginScan(now, policy, true)).toBeUndefined();
  } finally {
    other.close();
    store.close();
  }
});

it("serializes simultaneous project claims from separate SQLite processes", async () => {
  const { store, database } = create();
  try {
    const args = { ...options(store), after: undefined, authorized: undefined };
    const program = `
      import { MemoryStore } from "@duya/agent-dreaming/store";
      const store = new MemoryStore(process.argv[1], "demo");
      try {
        const options = JSON.parse(process.argv[2]);
        const lease = store.autoDream.claim({ ...options, after: new Map(), authorized: () => true });
        process.stdout.write(lease ? "claimed" : "busy");
      } finally { store.close(); }
    `;
    const exec = promisify(execFile);
    const results = await Promise.all([1, 2].map(() =>
      exec(process.execPath, ["--input-type=module", "-e", program, database, JSON.stringify(args)])));
    expect(results.map(r => r.stdout).sort()).toEqual(["busy", "claimed"]);
  } finally { store.close(); }
});
