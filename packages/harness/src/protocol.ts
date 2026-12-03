/**
 * Minimal Common Interaction Contract (`@duya/harness/protocol`).
 *
 * Strictly browser-safe: zero `node:*`, zero `runtime/`, zero `kits/`, zero `extensions/`.
 * Kept intentionally small (control-state base, entry envelope with `sourceCallId`,
 * `common.system_note`, and `AgentManifest`) so non-chat agents are never forced into a chat schema.
 */

export interface CommonPendingTrapRef {
  trapId: string;
  idempotencyKey: string;
  resource: string;
  action: string;
  args: Record<string, unknown>;
}

export interface CommonControlState {
  /** Self-describing protocol identifier matching ActorRecord.metadata.protocol (e.g. "duya.coding/v1"). */
  protocol: string;
  /** Standard composable trait identifiers matching ActorRecord.metadata.traits (e.g. ["duya.conversation/v1"]). */
  traits?: string[];
  schemaVersion: number;
  phase: "idle" | "running" | "awaiting_trap" | "awaiting_input";
  pendingTrap: CommonPendingTrapRef | null;
}

export interface CommonEntryEnvelope {
  kind: string;
  /** Correlates persisted entries with Kernel Push(Delta).call_id for flicker-free projection deduplication. */
  sourceCallId?: string;
}

export type CommonSystemNoteReason =
  | "cancelled"
  | "unknown_effect"
  | "trap_denied"
  | "error"
  | "config_changed"
  | "stale_steer";

export interface CommonSystemNoteEntry extends CommonEntryEnvelope {
  kind: "common.system_note";
  sourceCallId?: string;
  reason: CommonSystemNoteReason;
  detail: unknown;
}

export interface CommonTrapResolvedPayload {
  kind: "trap_resolved";
  trap_id: string;
  decision: "approve" | "deny";
}

export interface AgentResourceRequirement {
  resource: string;
  actions: string[];
  optional?: boolean;
  reason?: string;
}

export interface AgentManifest {
  name: string;
  /** Registration name used by the host when it differs from the Agent name. */
  harnessName?: string;
  version: string;
  description?: string;
  entrypoint: {
    program: string;
    args: string[];
  };
  protocol: {
    id: string;
    traits?: string[];
  };
  assets?: {
    skillsDir?: string;
  };
  requires?: {
    models?: string[];
    resources?: AgentResourceRequirement[];
  };
}

export const ACTOR_PROTOCOL_METADATA_KEY = "protocol" as const;
export const ACTOR_TRAITS_METADATA_KEY = "traits" as const;

export function extractSourceCallId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const sc = (data as Record<string, unknown>).sourceCallId;
  return typeof sc === "string" && sc.length > 0 ? sc : undefined;
}

export * from "./traits/artifacts.js";
export * from "./traits/conversation.js";
export * from "./traits/interaction.js";

export * from "./commands.js";
