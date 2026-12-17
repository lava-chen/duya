import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { UsageCheckpoint, UsageSink } from "@duya/ai/inference";

const validId = (id: string) => /^[a-z0-9][a-z0-9_.:-]{0,63}$/.test(id);
const units = new Set(["tokens", "milliseconds", "audio_ms", "frames", "action_steps", "requests"]);
const sources = new Set(["provider", "local_observation", "estimate"]);
const valueKey = (m: UsageCheckpoint["measurements"][number]) => [m.unit, m.source, m.dimension].join(":");

function normalized(checkpoint: UsageCheckpoint): UsageCheckpoint {
  if (!validId(checkpoint.operationId) || !Number.isSafeInteger(checkpoint.sequence) || checkpoint.sequence < 0 ||
      checkpoint.measurements.length > 64 || !["partial", "complete", "incomplete"].includes(checkpoint.status)) {
    throw new Error("Invalid inference usage checkpoint");
  }
  const keys = new Set<string>();
  const measurements = checkpoint.measurements.map(m => {
    const key = valueKey(m);
    if (!units.has(m.unit) || !sources.has(m.source) || !validId(m.dimension) || keys.has(key) ||
        !Number.isFinite(m.value) || m.value < 0) throw new Error("Invalid inference usage metric");
    keys.add(key);
    return { unit: m.unit, source: m.source, dimension: m.dimension, value: m.value };
  }).sort((a, b) => valueKey(a).localeCompare(valueKey(b)));
  return { operationId: checkpoint.operationId, sequence: checkpoint.sequence, status: checkpoint.status, measurements };
}

/**
 * Private per-run file under a trusted Host directory. One writer; never reopen it
 * for writes after a crash. A replacement run gets a different file and identity.
 */
export class InferenceUsageLedger implements UsageSink {
  private readonly db: DatabaseSync;
  constructor(path: string, runId: string) {
    if (!validId(runId)) throw new Error("Invalid inference run identification");
    closeSync(openSync(path, "wx", 0o600));
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA synchronous=FULL; BEGIN;
        CREATE TABLE owner (run_id TEXT NOT NULL, pid INTEGER NOT NULL);
        CREATE TABLE usage (id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL);
      `);
      this.db.prepare("INSERT INTO owner VALUES (?,?)").run(runId, process.pid);
      this.db.exec("COMMIT");
    } catch (err) { this.db.close(); throw err; }
  }

  record(checkpoint: UsageCheckpoint): void {
    const current = normalized(checkpoint);
    const serialized = JSON.stringify(current);
    const row = this.db.prepare("SELECT checkpoint FROM usage WHERE id=?").get(current.operationId);
    if (row) {
      const previous = JSON.parse(String(row.checkpoint)) as UsageCheckpoint;
      if (current.sequence < previous.sequence) return;
      if (current.sequence === previous.sequence) {
        if (serialized === row.checkpoint) return;
        throw new Error("Conflicting inference usage checkpoint");
      }
      if (previous.status !== "partial") throw new Error("Inference usage already settled");
      const measures = new Map(current.measurements.map(m => [valueKey(m), m.value]));
      if (previous.measurements.some(m => (measures.get(valueKey(m)) ?? -1) < m.value)) {
        throw new Error("Inference usage must be cumulative");
      }
    }
    this.db.prepare("INSERT OR REPLACE INTO usage VALUES (?,?)").run(current.operationId, serialized);
  }

  close(): void { this.db.close(); }
}

/** Only call from the same trusted Host/PID namespace. PID reuse conservatively leaves recovery blocked. */
export function recoverInferenceUsage(path: string, runId: string): readonly UsageCheckpoint[] {
  const db = new DatabaseSync(path);
  try {
    const owner = db.prepare("SELECT run_id, pid FROM owner").get();
    const pid = Number(owner?.pid);
    if (runId !== owner?.run_id || !Number.isSafeInteger(pid) || pid < 1) throw new Error("Inference run owner not verified");
    try { process.kill(pid, 0); throw new Error("Inference run owner may still be alive"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    const rows = db.prepare("SELECT checkpoint FROM usage ORDER BY id").all()
      .map(row => JSON.parse(String(row.checkpoint)) as UsageCheckpoint);
    const update = db.prepare("UPDATE usage SET checkpoint=? WHERE id=?");
    for (const checkpoint of rows) {
      if (checkpoint.status !== "partial") continue;
      const next = { ...checkpoint, status: "incomplete" as const, sequence: checkpoint.sequence + 1 };
      update.run(JSON.stringify(next), next.operationId);
      Object.assign(checkpoint, next);
    }
    db.exec("COMMIT");
    return rows;
  } finally { db.close(); }
}
