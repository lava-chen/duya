import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { digest, type Stamp } from "../model.mts";
import type { ExtractionPlan } from "../store.mts";
import { AUTO_LEASE_MS, AUTO_SCAN_INTERVAL_MS, type AutoDreamPolicy, type AutoSkipReason } from "./policy.mts";

export type AutoCutoff = { sessionId: string; upToEntrySeq: number; segmentIds: string[] };
export type AutoLease = Stamp & { key: string; policyDigest: string; inputDigest: string };
type Control = { enabled: number | null; first_check_ms: number; checked_ms: number; reason: string; next_check_ms: number };
type Transaction = <T>(work: () => T, write?: boolean) => T;

export class AutoDreamLedger {
  private readonly db: DatabaseSync;
  private readonly transaction: Transaction;
  private readonly stamp: () => Stamp;

  constructor(db: DatabaseSync, transaction: Transaction, stamp: () => Stamp) {
    this.db = db;
    this.transaction = transaction;
    this.stamp = stamp;
  }

  private control() {
    return this.db.prepare("SELECT * FROM auto_dream_control WHERE singleton=1").get() as Control | undefined;
  }

  enabled(policy: AutoDreamPolicy) {
    const override = this.control()?.enabled;
    return override == null ? policy.enabled : override === 1;
  }

  setEnabled(enabled: boolean, now: number) {
    this.db.prepare(`INSERT INTO auto_dream_control VALUES(1,?, ?,0,'unchecked',0)
      ON CONFLICT(singleton) DO UPDATE SET enabled=excluded.enabled, next_check_ms=0`).run(Number(enabled), now);
  }

  checked(now: number, reason: string, next = now + AUTO_SCAN_INTERVAL_MS) {
    this.db.prepare(`INSERT INTO auto_dream_control VALUES(1,NULL,?,?,?,?)
      ON CONFLICT(singleton) DO UPDATE SET checked_ms=excluded.checked_ms,reason=excluded.reason,
      next_check_ms=excluded.next_check_ms`).run(now, now, reason, next);
  }

  private active(now: number) {
    return this.db.prepare(`SELECT d.run_key,d.actor_id,a.lease_until_ms FROM dream_runs d
      JOIN auto_dream_runs a USING(run_key) WHERE a.outcome IS NULL AND a.lease_until_ms>?`).get(now);
  }

  private pending(now: number) {
    const stamp = this.stamp();
    return this.db.prepare(`SELECT d.candidate_id FROM auto_dream_runs a JOIN dream_runs d USING(run_key)
      WHERE a.outcome='candidate' AND a.base_version=? AND a.revocation_epoch=? AND a.finished_ms+a.candidate_ttl_ms>?
        AND NOT EXISTS(SELECT 1 FROM publish_commits p WHERE p.candidate_id=d.candidate_id)
      ORDER BY a.finished_ms DESC LIMIT 1`).get(stamp.head_version, stamp.revocation_epoch, now);
  }

  status(now: number, policy: AutoDreamPolicy) {
    return this.transaction(() => this.readStatus(now, policy), false);
  }

  private readStatus(now: number, policy: AutoDreamPolicy) {
    const last = this.control();
    const result = this.db.prepare(`SELECT a.finished_ms,a.outcome,d.failure FROM auto_dream_runs a
      JOIN dream_runs d USING(run_key) WHERE a.finished_ms IS NOT NULL ORDER BY a.finished_ms DESC LIMIT 1`).get();
    const success = this.db.prepare(`SELECT MAX(finished_ms) AS time FROM auto_dream_runs
      WHERE outcome IN ('candidate','empty','rejected')`).get();
    const failed = this.db.prepare(`SELECT COUNT(*) AS n FROM auto_dream_runs
      WHERE outcome='failed' AND finished_ms>COALESCE(
        (SELECT MAX(finished_ms) FROM auto_dream_runs WHERE outcome IN ('candidate','empty','rejected')),0)`).get();
    const retry = result?.outcome === "failed" && typeof result.finished_ms === "number"
      ? result.finished_ms + Math.min(24 * 3_600_000, AUTO_SCAN_INTERVAL_MS * 2 ** Math.min(10, Number(failed?.n) - 1)) : 0;
    const lastSuccess = typeof success?.time === "number" ? success.time : null;
    return {
      enabled: this.enabled(policy), profile: policy.profile ?? null,
      last_checked_ms: last?.checked_ms || null, last_decision: last?.reason ?? null,
      first_check_ms: last?.first_check_ms ?? now, last_success_ms: lastSuccess,
      running: this.active(now) ?? null, pending_candidate_id: this.pending(now)?.candidate_id ?? null,
      last_outcome: result ?? null, retry_at_ms: retry || null,
      next_check_ms: Math.max(last?.next_check_ms ?? 0, retry, lastSuccess === null ? 0 : lastSuccess + policy.intervalMs),
    };
  }

  history() {
    return this.transaction(() => this.db.prepare(`SELECT a.finished_ms,a.outcome,d.failure
      FROM auto_dream_runs a JOIN dream_runs d USING(run_key)
      WHERE a.finished_ms IS NOT NULL ORDER BY a.finished_ms DESC, a.run_key LIMIT 20`).all(), false)
      .map(row => ({ finished: Number(row.finished_ms), outcome: String(row.outcome),
        failure: row.failure === null ? null : String(row.failure) }));
  }

  beginScan(now: number, policy: AutoDreamPolicy, explicit: boolean) {
    return this.transaction(() => {
      const gate = this.timeGate(now, policy, explicit);
      if (!gate) this.checked(now, "scanning");
      return gate;
    });
  }

  private timeGate(now: number, policy: AutoDreamPolicy, explicit: boolean): { reason: AutoSkipReason; next?: number } | undefined {
    const status = this.readStatus(now, policy);
    if (status.running) return { reason: "lease_busy", next: Number(status.running.lease_until_ms) };
    if (status.pending_candidate_id) return { reason: "candidate_pending" };
    if (status.retry_at_ms !== null && now < status.retry_at_ms) return { reason: "backoff", next: status.retry_at_ms };
    if (status.last_success_ms !== null && now < status.last_success_ms + policy.intervalMs) {
      return { reason: "interval", next: status.last_success_ms + policy.intervalMs };
    }
    if (!explicit && now < status.next_check_ms) return { reason: "scan_cooldown", next: status.next_check_ms };
  }

  watermarks(): Map<string, number> {
    const rows = this.db.prepare(`SELECT a.cutoffs FROM auto_dream_runs a JOIN dream_runs d USING(run_key)
      WHERE a.outcome IN ('empty','rejected') OR (a.outcome='candidate' AND EXISTS(
        SELECT 1 FROM publish_commits p WHERE p.candidate_id=d.candidate_id))`).all();
    const watermarks = new Map<string, number>();
    for (const row of rows) for (const cutoff of JSON.parse(String(row.cutoffs)) as AutoCutoff[]) {
      watermarks.set(cutoff.sessionId, Math.max(watermarks.get(cutoff.sessionId) ?? 0, cutoff.upToEntrySeq));
    }
    return watermarks;
  }

  reclaim(now: number) {
    return this.transaction(() => {
      const expired = this.db.prepare(`SELECT d.run_key,d.actor_id FROM dream_runs d JOIN auto_dream_runs a USING(run_key)
        WHERE a.outcome IS NULL AND a.lease_until_ms<=?`).all(now) as { run_key: string; actor_id: string | null }[];
      for (const row of expired) this.finishFailure(row.run_key, now, "failed", "lease_expired");
      return this.db.prepare(`SELECT d.run_key,d.actor_id FROM dream_runs d JOIN auto_dream_runs a USING(run_key)
        WHERE a.outcome='failed' AND d.failure='lease_expired'`).all() as typeof expired;
    });
  }

  released(key: string) {
    this.db.prepare("UPDATE dream_runs SET failure='lease_recovered' WHERE run_key=? AND failure='lease_expired'").run(key);
  }

  claim(options: {
    policy: AutoDreamPolicy; policyDigest: string; now: number; socket: string; plan: ExtractionPlan;
    cutoffs: AutoCutoff[]; baseline: Stamp; after: ReadonlyMap<string, number>; authorized: () => boolean;
  }): AutoLease | undefined {
    const { policy, policyDigest, now, socket, plan, cutoffs, baseline, after } = options;
    return this.transaction(() => {
      const stamp = this.stamp();
      if (!options.authorized() || !this.enabled(policy) || !plan.windows.length || this.timeGate(now, policy, true) ||
          baseline.head_version !== stamp.head_version || baseline.revocation_epoch !== stamp.revocation_epoch ||
          plan.revocation_epoch !== stamp.revocation_epoch) return;
      const watermarks = this.watermarks();
      if (cutoffs.some(c => (watermarks.get(c.sessionId) ?? 0) !== (after.get(c.sessionId) ?? 0))) return;
      if (this.db.prepare(`SELECT 1 FROM auto_dream_runs a JOIN dream_runs d USING(run_key)
        WHERE a.outcome IS NULL OR d.failure='lease_expired' LIMIT 1`).get()) return;
      const key = "reflect-" + randomUUID();
      const windowDigests = plan.windows.map(w => w.window_digest);
      const inputDigest = digest({ cutoffs, windowDigests });
      this.db.prepare("INSERT INTO dream_runs(run_key,kernel_socket,owner_pid,status) VALUES(?,?,?,'PREPARING')")
        .run(key, socket, process.pid);
      this.db.prepare("INSERT INTO auto_dream_runs VALUES(?,?,?,?,?,?,?,NULL,NULL,?,?)")
        .run(key, stamp.head_version, stamp.revocation_epoch, policyDigest, inputDigest, now + AUTO_LEASE_MS, policy.candidateTtlMs,
          JSON.stringify(cutoffs), JSON.stringify(windowDigests));
      this.checked(now, "claimed");
      return { ...stamp, key, policyDigest, inputDigest };
    });
  }

  current(lease: AutoLease, now: number) {
    const stamp = this.stamp();
    return stamp.head_version === lease.head_version && stamp.revocation_epoch === lease.revocation_epoch &&
      this.control()?.enabled !== 0 &&
      !!this.db.prepare(`SELECT 1 FROM auto_dream_runs WHERE run_key=? AND outcome IS NULL AND lease_until_ms>?
        AND policy_digest=? AND input_digest=?`).get(lease.key, now, lease.policyDigest, lease.inputDigest);
  }

  renew(lease: AutoLease, now: number) {
    return this.transaction(() => {
      if (!this.current(lease, now)) return false;
      this.db.prepare("UPDATE auto_dream_runs SET lease_until_ms=? WHERE run_key=?").run(now + AUTO_LEASE_MS, lease.key);
      return true;
    });
  }

  assign(lease: AutoLease, actorId: string, now: number) {
    this.transaction(() => {
      if (!this.current(lease, now)) throw new Error("Auto-Dreaming lease is no longer current");
      const change = this.db.prepare("UPDATE dream_runs SET actor_id=?,status='DISPATCHED' WHERE run_key=? AND status='PREPARING'")
        .run(actorId, lease.key);
      if (!change.changes) throw new Error("Auto-Dreaming Actor already assigned");
    });
  }

  // This is part of the same write transaction as staging the candidate.
  completeInTransaction(lease: AutoLease, plan: ExtractionPlan, candidateId: string, empty: boolean, now: number) {
    if (!this.current(lease, now) || !this.db.prepare("SELECT 1 FROM dream_runs WHERE run_key=? AND status='DISPATCHED'").get(lease.key)) {
      throw new Error("Auto-Dreaming lease is no longer current");
    }
    const row = this.db.prepare("SELECT window_digests FROM auto_dream_runs WHERE run_key=?").get(lease.key);
    if (row?.window_digests !== JSON.stringify(plan.windows.map(w => w.window_digest))) throw new Error("Auto-Dreaming evidence changed");
    this.db.prepare("UPDATE auto_dream_runs SET outcome=?,finished_ms=? WHERE run_key=?")
      .run(empty ? "empty" : "candidate", now, lease.key);
    this.db.prepare("UPDATE dream_runs SET status='COMPLETED',candidate_id=? WHERE run_key=?")
      .run(empty ? null : candidateId, lease.key);
    this.checked(now, empty ? "no_changes" : "candidate_ready");
  }

  private finishFailure(key: string, now: number, outcome: "failed" | "cancelled", failure: string) {
    this.db.prepare("UPDATE auto_dream_runs SET outcome=?,finished_ms=? WHERE run_key=? AND outcome IS NULL").run(outcome, now, key);
    this.db.prepare("UPDATE dream_runs SET status='FAILED',failure=? WHERE run_key=? AND status!='COMPLETED'").run(failure, key);
  }

  fail(lease: AutoLease, now: number, cancelled: boolean, reason?: "model_timeout" | "driver_error" | "actor_failed" | "reflection_timeout") {
    this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM auto_dream_runs WHERE run_key=? AND outcome IS NULL AND lease_until_ms>?").get(lease.key, now)) return;
      const outcome = cancelled ? "cancelled" : "failed";
      this.finishFailure(lease.key, now, outcome, cancelled ? outcome : reason ?? outcome);
      this.checked(now, outcome);
    });
  }

  reject(candidateId: string) {
    this.transaction(() => {
      if (this.pending(Date.now())?.candidate_id !== candidateId) throw new Error("No current automatic candidate with that ID");
      this.db.prepare(`UPDATE auto_dream_runs SET outcome='rejected' WHERE outcome='candidate' AND run_key IN
        (SELECT run_key FROM dream_runs WHERE candidate_id=?)`).run(candidateId);
      this.db.exec("UPDATE auto_dream_control SET next_check_ms=0 WHERE singleton=1");
    });
  }

  reviewClosed(candidateId: string, now = Date.now()) {
    return !!this.db.prepare(`SELECT 1 FROM auto_dream_runs a JOIN dream_runs d USING(run_key)
      WHERE d.candidate_id=? AND (a.outcome='rejected' OR
        (a.outcome='candidate' AND a.finished_ms+a.candidate_ttl_ms<=? AND NOT EXISTS(
          SELECT 1 FROM publish_commits p WHERE p.candidate_id=d.candidate_id)))`).get(candidateId, now);
  }
}
