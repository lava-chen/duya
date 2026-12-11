import type { JsonValue } from "@duya-ai/protocol";

/** Wiki/Note semantic memory capabilities. Declaring one never grants access. */
export const MEMORY_READ_CONTRACT: "duya.memory.read/v1";
export const MEMORY_PROPOSE_CONTRACT: "duya.memory.propose/v1";
export const MEMORY_TRACE_CONTRACT: "duya.memory.trace/v1";

/** Opaque IDs and scopes are supplied by the trusted host, never by the model. */
export interface MemoryBinding {
  binding_id: string;
  scope: { kind: string; id: string };
  actions: MemoryAction[];
  /** Current revocation generation, if the provider supports safe startup caching. */
  revocation_epoch?: number;
}
export type MemoryAction = "startup" | "wiki" | "page" | "note" | "trace" | "propose";
export interface MemoryReference { session_id: string; entry_id: string }
export interface MemoryNote {
  entry_id: string;
  key: string;
  category: "convention" | "pitfall" | "status";
  value: string;
  observed_at: string | null;
  author_kind: "dream" | "user";
  evidence_refs: MemoryReference[];
}
export interface MemoryVersion { version: string; revocation_epoch: number }
export interface MemoryInputs {
  bindings: Record<string, never>;
  startup: { binding_id: string; max_bytes?: number };
  wiki: { binding_id: string; query: string };
  page: { binding_id: string; topic: string };
  note: { binding_id: string; entry_id: string };
  trace: { binding_id: string; query: string };
  propose: { binding_id: string; key: string; category: MemoryNote["category"]; value: string;
    session_id: string; entry_id: string; quote: string };
}
export interface MemoryOutputs {
  bindings: { bindings: MemoryBinding[] };
  startup: MemoryVersion & { summary: string };
  wiki: MemoryVersion & { pages: { topic: string; note_count: number; hits: number }[] };
  page: (MemoryVersion & { topic: string; notes: MemoryNote[]; synthesis: MemoryNote[];
    semantic_links: string[]; links: { topic: string; shared_sessions: number }[]; next_offset: number | null }) | null;
  note: (MemoryVersion & { note: MemoryNote }) | null;
  trace: { matches: (MemoryReference & { observed_at: string | null; text: string; score: number })[] };
  propose: { candidate_id: string; staging: "awaiting_operator_review" };
}
export type MemoryErrorCode = "PERMISSION_DENIED" | "PROVIDER_UNAVAILABLE" | "PLUGIN_DISABLED" |
  "SCOPE_DENIED" | "VERSION_EXPIRED" | "INVALID_ARGUMENT";

/** JSON Schemas for the contract's action inputs and outputs. */
export const MEMORY_ACTION_SCHEMAS: Readonly<Record<keyof MemoryInputs, {
  readonly input: JsonValue;
  readonly output: JsonValue;
}>>;

/** A host-validated, bounded export of completed turns from a registered Harness. */
export interface SessionEvidence {
  format: "duya.session-evidence/v1";
  harness_id: string;
  actor_id: string;
  session_id: string;
  project_scope: string;
  watermark: number;
  redaction: { policy: string; redactions: number };
  turns: { turn_id: string; complete: true; entries: { entry_id: string; entry_seq: number; text: string }[] }[];
}
export const SESSION_EVIDENCE_SCHEMA: JsonValue;
