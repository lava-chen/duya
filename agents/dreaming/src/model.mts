import { createHash } from "node:crypto";

export type SourceRef = { session_id: string; entry_id: string };
export type Category = "convention" | "pitfall" | "status";
export type Observation = { key: string; category: Category; value: string; observed_at: string };
export type Entry = { entry_id: string; text: string; observed_at?: string; observation?: Observation };
export type Turn = { turn_id: string; entries: Entry[] };
export type Window = { session_id: string; segment_id: string; turns: Turn[] };
export type Session = { session_id: string; segments: { segment_id: string; turns: Turn[] }[] };
export type SyntheticInput = { format: "duya.dreaming.synthetic/v1"; project_id: string; sessions: Session[] };
export type Draft = Observation & { evidence_refs: SourceRef[] };
export type Extracted = Draft & { input_refs: SourceRef[] };
export type Memory = Omit<Observation, "observed_at"> & { observed_at: string | null; entry_id: string;
  author_kind: "dream" | "user"; evidence_refs: SourceRef[]; input_refs: SourceRef[];
  reflection?: { kind: "note"|"wiki"|"correct"|"conflict"; related_keys:string[]; depends_on:string[] }; };
export type Change =
  | { type: "add"; entry: Memory }
  | { type: "supersede"; previous: Memory; entry: Memory }
  | { type: "conflict_needs_review"; previous: Memory; entry: Memory; reason: "user_rule" | "contradictory_evidence" | "possible_duplicate" };
export type Review = { candidate_id: string; candidate_digest: string; base_version: number; revocation_epoch: number };
export type Candidate = Review & { changes: Change[] };
export type Stamp = { head_version: number; revocation_epoch: number };

export const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

export function digest(input: unknown): string {
  const encode = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(encode);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => compare(a, b)).map(([key, item]) => [key, encode(item)]));
    }
    return value;
  };
  return createHash("sha256").update(JSON.stringify(encode(input))).digest("hex");
}
export const refKey = (ref: SourceRef): string => JSON.stringify([ref.session_id, ref.entry_id]);
export const logicalId = (key: string): string => `mem_${digest(key)}`;

export function fields(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected object: ${label}`);
  return value as Record<string, unknown>;
}
export function identifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}
export function prose(value: unknown, label: string, max = 4096): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > max) throw new Error(`Invalid ${label}`);
  return value;
}
function list(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 1000) throw new Error(`Invalid ${label}`);
  return value;
}
function unique(seen: Set<string>, id: string, label: string): string {
  if (seen.has(id)) throw new Error(`Duplicate ${label}: ${id}`);
  seen.add(id);
  return id;
}
function observedAt(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
    throw new Error("Invalid observed_at (expected UTC timestamp)");
  }
  const date = new Date(value);
  const source = value.replace(/Z$/, value.includes(".") ? "Z" : ".000Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== source) throw new Error("Invalid observed_at");
  return date.toISOString();
}
export function observation(value: unknown): Observation {
  const row = fields(value, "observation");
  const category = row.category;
  if (category !== "convention" && category !== "pitfall" && category !== "status") throw new Error("Invalid category");
  return { key: identifier(row.key, "memory key"), category, value: prose(row.value, "observation value"), observed_at: observedAt(row.observed_at) };
}
export function sourceRef(value: unknown): SourceRef {
  const row = fields(value, "source reference");
  return { session_id: identifier(row.session_id, "session_id"), entry_id: identifier(row.entry_id, "entry_id") };
}

export function parseInput(value: unknown): SyntheticInput {
  return { format: "duya.dreaming.synthetic/v1", ...parseSessions(value, false) };
}

export function parseCodingInput(value: unknown) {
  return parseSessions(value, true);
}

function parseSessions(value: unknown, trustedCoding: boolean) {
  const root = fields(value, "input");
  if (root.format !== (trustedCoding ? "duya.dreaming.coding-export/v1" : "duya.dreaming.synthetic/v1")) {
    throw new Error(trustedCoding ? "Expected a trusted Coding export" : "Only synthetic v1 inputs are supported");
  }
  const sessionIds = new Set<string>();
  const sessions = list(root.sessions, "sessions").map(raw => {
    const session = fields(raw, "session");
    const entryIds = new Set<string>(), segmentIds = new Set<string>(), turnIds = new Set<string>();
    const segments = list(session.segments, "segments").map(raw => {
      const segment = fields(raw, "segment");
      if (segment.complete !== true) throw new Error("Task segments must be complete");
      const turns = list(segment.turns, "turns").map(raw => {
        const turn = fields(raw, "turn");
        if (turn.complete !== true) throw new Error("Turns must be complete");
        const entries = list(turn.entries, "entries").map(raw => {
          const entry = fields(raw, "entry");
          return {
            entry_id: unique(entryIds, identifier(entry.entry_id, "entry_id"), "entry_id"),
            text: prose(entry.text, "entry text", 64 * 1024),
            ...(!trustedCoding && entry.observation !== undefined ? { observation: observation(entry.observation) } : {}),
            ...(trustedCoding ? { observed_at: observedAt(entry.observed_at) } : {}),
          };
        });
        return { turn_id: unique(turnIds, identifier(turn.turn_id, "turn_id"), "turn_id"), entries };
      });
      return { segment_id: unique(segmentIds, identifier(segment.segment_id, "segment_id"), "segment_id"), turns };
    });
    return { session_id: unique(sessionIds, identifier(session.session_id, "session_id"), "session_id"), segments };
  });
  return { project_id: identifier(root.project_id, "project_id"), sessions };
}
