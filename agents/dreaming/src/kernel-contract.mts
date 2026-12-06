import { inputRefs, windowDigest } from "./extract.mts";
import { digest, fields, observation, parseInput, refKey, sourceRef, type Window } from "./model.mts";
import type { ExtractionPlan, WindowResult } from "./store.mts";

export const CANDIDATE_KIND = "dreaming.candidate.v1";
export const FAILURE_KIND = "dreaming.failure.v1";
export const SNAPSHOT_PATH = "/dream-input/snapshot.json";
export const SNAPSHOT_LIMIT = 2 * 1024 * 1024;
export const WINDOW_LIMIT = 128;
export const RESULT_BYTES = 64 * 1024;
export const RESULT_ENTRIES = 96;
export type Snapshot = { project_id: string; extractor_version: string; windows: Window[] };
export type KernelResult = { format: typeof CANDIDATE_KIND; run_key: string; results: WindowResult[] };
export type CandidateEntry = { kind: string; data: unknown };

export function checkSize(value: unknown, limit: number, label: string): void {
  if (Buffer.byteLength(JSON.stringify(value)) > limit) throw new Error(`${label} exceeds byte limit`);
}

export function snapshotFor(plan: ExtractionPlan): Snapshot {
  const snapshot = { project_id: plan.project_id, extractor_version: plan.extractor_version,
    windows: plan.windows.filter(item => !item.hit).map(item => item.window) };
  checkSize(snapshot, SNAPSHOT_LIMIT, "Snapshot");
  if (snapshot.windows.length > WINDOW_LIMIT) throw new Error("Snapshot exceeds window limit");
  return snapshot;
}

export const runKey = (snapshot: Snapshot): string => `dream-v1-${digest(snapshot)}`;

export function decodeSnapshot(raw: unknown): Snapshot {
  checkSize(raw, SNAPSHOT_LIMIT, "Snapshot");
  const data = fields(raw, "snapshot");
  if (typeof data.extractor_version !== "string" || !Array.isArray(data.windows) ||
      !data.windows.length || data.windows.length > WINDOW_LIMIT) throw new Error("Invalid snapshot");
  const windows = data.windows.map(raw => {
    const w = fields(raw, "window");
    if (!Array.isArray(w.turns)) throw new Error("Invalid window turns");
    const session = parseInput({ format: "duya.dreaming.synthetic/v1", project_id: data.project_id, sessions: [{
      session_id: w.session_id, segments: [{
        segment_id: w.segment_id, complete: true, turns: w.turns.map(turn => ({ ...fields(turn, "turn"), complete: true })),
      }],
    }] }).sessions[0];
    return { session_id: session.session_id, segment_id: session.segments[0].segment_id, turns: session.segments[0].turns };
  });
  const snapshot = { project_id: String(data.project_id), extractor_version: data.extractor_version, windows };
  if (digest(raw) !== digest(snapshot)) throw new Error("Snapshot does not match canonical schema");
  return snapshot;
}

export function sealResult(key: string, results: WindowResult[]): KernelResult {
  if (results.length > WINDOW_LIMIT || results.reduce((n, r) => n + r.drafts.length, 0) > RESULT_ENTRIES) {
    throw new Error("Candidate exceeds entry limit");
  }
  const packet: KernelResult = { format: CANDIDATE_KIND, run_key: key, results };
  checkSize(packet, RESULT_BYTES, "Candidate");
  return packet;
}

export function validateResult(raw: unknown, key: string, windows: Window[]): WindowResult[] {
  checkSize(raw, RESULT_BYTES, "Candidate");
  const packet = fields(raw, "candidate");
  if (packet.format !== CANDIDATE_KIND || packet.run_key !== key || !Array.isArray(packet.results) ||
      packet.results.length !== windows.length || windows.length > WINDOW_LIMIT) {
    throw new Error("Candidate does not belong to this run");
  }
  let count = 0;
  const results = packet.results.map((value, i): WindowResult => {
    const result = fields(value, "window result");
    const window = windows[i]!;
    const window_digest = windowDigest(window);
    if (result.window_digest !== window_digest || !Array.isArray(result.drafts)) throw new Error("Invalid window result");
    count += result.drafts.length;
    if (count > RESULT_ENTRIES) throw new Error("Candidate exceeds entry limit");
    const input_refs = inputRefs(window);
    const allowed = new Set(input_refs.map(refKey));
    return { window_digest, drafts: result.drafts.map(raw => {
      const draft = fields(raw, "draft");
      if (!Array.isArray(draft.evidence_refs) || !draft.evidence_refs.length || !Array.isArray(draft.input_refs) ||
          digest(draft.input_refs) !== digest(input_refs)) throw new Error("Invalid candidate lineage");
      const evidence_refs = draft.evidence_refs.map(sourceRef);
      if (new Set(evidence_refs.map(refKey)).size !== evidence_refs.length || evidence_refs.some(ref => !allowed.has(refKey(ref)))) {
        throw new Error("Invalid candidate evidence");
      }
      return { ...observation(draft), evidence_refs, input_refs };
    }) };
  });
  if (digest(sealResult(key, results)) !== digest(raw)) throw new Error("Candidate does not match canonical schema");
  return results;
}

export function acceptEntries(status: string, entries: readonly CandidateEntry[], key: string, windows: Window[]) {
  if (status !== "TERMINATED") throw new Error("Dreaming actor did not terminate successfully");
  const matching = entries.filter(entry => entry.kind === CANDIDATE_KIND);
  if (matching.length !== 1 || entries.some(entry => entry.kind === FAILURE_KIND)) {
    throw new Error("Dreaming actor must commit exactly one candidate and no failure");
  }
  return validateResult(matching[0]!.data, key, windows);
}
