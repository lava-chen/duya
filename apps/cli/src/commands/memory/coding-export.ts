import { digest, identifier } from "@duya/agent-dreaming/model";
import { redactCredentials } from "@duya/agent-dreaming/redact";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { ActorRecord, StateEntryRecord } from "@duya-ai/protocol";
import { MEMORY_SCOPE_METADATA, type HostMemoryProject } from "./host-project.js";

type CodingActorRecord = Pick<ActorRecord,
  "actor_id" | "harness_spec" | "metadata" | "environment" | "mounts" | "status"> & Partial<Pick<ActorRecord,
    "latest_cp_seq" | "last_channel_seq" | "updated_at_ms" | "parent_actor_id" | "fork_source" | "kill_requested" | "pause_requested" | "wake_at_ms">>;
type ActorReader = Pick<KernelClient["actors"], "entries"> & {
  get(actorId: string): Promise<{ actor: CodingActorRecord }>;
};
const MAX_SESSIONS = 10;
const MAX_RECORDS = 10_000;
const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 3900;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function matchesCodingWorkspace(actor: CodingActorRecord, sessionId: string, project: HostMemoryProject, scopeId: string) {
  const binding = actor.environment;
  const metadata = object(actor.metadata);
  const scope = metadata?.[MEMORY_SCOPE_METADATA];
  return !(actor.actor_id !== sessionId || actor.harness_spec.type !== "template" || actor.harness_spec.name !== "duya-coding" ||
      metadata?.protocol !== "duya.coding/v1" || (scope !== undefined && scope !== scopeId) ||
      binding?.environment.kind !== "local" || binding.profile === "host" ||
      binding.workspace.cwd !== project.workspace || binding.workspace.roots.length !== 1 ||
      binding.workspace.roots[0]?.path !== project.workspace ||
      actor.mounts.some(mount => mount.virtual_path === "/workspace" && mount.host_path !== project.workspace));
}

type SafeEntry = { entry_id: string; text: string; observed_at: string };
type Task = { turn_id: string; complete: true; entries: SafeEntry[] };
export interface SessionExportCutoff {
  sessionId: string;
  upToEntrySeq: number;
  segmentIds: string[];
}
type FrozenTurn = { task: Task; end: number; redactions: number };
function projectText(data: Record<string, unknown>) {
  if (!Array.isArray(data.content)) return "";
  // Positive selection excludes attachments, tool inputs, reasoning and binary blocks.
  return data.content.flatMap(part => {
    const block = object(part);
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("\n");
}

function clip(text: string) {
  if (Buffer.byteLength(text) <= MAX_TEXT_BYTES) return text;
  const suffix = "\n[Text clipped]";
  const bytes = Buffer.from(text);
  let end = MAX_TEXT_BYTES - Buffer.byteLength(suffix);
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + suffix;
}

function createCollector() {
  const turns: FrozenTurn[] = [];
  let current: Task | undefined;
  let completed = false;
  let redactions = 0;
  let size = 0;
  let lastStatus: unknown;
  const push = (entry: StateEntryRecord) => {
    const data = object(entry.data);
    if (!data || data.kind !== entry.kind) return;
    const turnId = data.turnId;
    if (entry.kind === "coding.turn_state" && typeof turnId === "string") {
      lastStatus = data.status;
      if (data.status === "streaming" && current?.turn_id !== turnId) {
        redactions = 0;
        current = { turn_id: identifier(turnId, "Coding turn ID"), complete: true, entries: [] };
        completed = false;
      } else if (current && current.turn_id === turnId) {
        if (data.status === "completed") completed = true;
        if (data.status === "failed" || data.status === "cancelled") {
          current = undefined;
          completed = false;
        }
      }
      return;
    }
    if (!current) return;
    const message = entry.kind === "conversation.user_msg" || entry.kind === "conversation.assistant_turn";
    if (message && turnId !== current.turn_id) return;
    if (entry.kind === "conversation.assistant_turn" && data.stopReason === "cancelled") {
      current = undefined;
      return;
    }
    const tool = entry.kind === "conversation.tool_result" && typeof data.toolName === "string" && typeof data.ok === "boolean";
    const raw = message ? projectText(data) : tool
      ? `Tool ${/^[A-Za-z0-9_.:-]{1,80}$/.test(data.toolName as string) ? data.toolName : "(unnamed)"} ${data.ok ? "succeeded" : "failed"}.`
      : "";
    if (raw.trim()) {
      const safe = redactCredentials(raw);
      redactions += safe.count;
      const projected = { entry_id: identifier(entry.entry_id, "Coding entry ID"),
        text: clip(safe.text), observed_at: new Date(entry.created_at_ms).toISOString() };
      size += Buffer.byteLength(JSON.stringify(projected));
      if (size > MAX_EXPORT_BYTES) throw new Error("Coding evidence exceeds the pilot export limit");
      current.entries.push(projected);
    }
    // Coding commits the completed marker immediately before its final assistant entry.
    if (completed && entry.kind === "conversation.assistant_turn") {
      if (current.entries.length) turns.push({ task: current, end: entry.entry_seq, redactions });
      current = undefined;
    }
  };
  return { push, result: () => ({ turns, active: !!current || (lastStatus !== undefined && !["completed", "cancelled", "failed"].includes(String(lastStatus))) }) };
}

type ExportOptions = {
  now: number;
  minIdleMs: number;
  after: ReadonlyMap<string, number>;
  authorize?: (sessionId: string) => boolean;
};
function idle(actor: CodingActorRecord, options: ExportOptions) {
  if (actor.parent_actor_id !== null || actor.fork_source !== null || actor.updated_at_ms === undefined ||
      actor.latest_cp_seq === undefined || options.now - actor.updated_at_ms < options.minIdleMs) return false;
  if (actor.status === "TERMINATED") return true;
  return actor.status === "PARKED" && actor.kill_requested === false && actor.pause_requested === false &&
    actor.wake_at_ms === null;
}

export async function collectCodingEvidence(actors: ActorReader, project: HostMemoryProject, scopeId: string, ids: string[],
  options?: ExportOptions) {
  if (ids.length === 0 || ids.length > MAX_SESSIONS || new Set(ids).size !== ids.length) {
    throw new Error("Select 1–10 unique Coding session IDs");
  }
  const sessionIds = ids.map(id => identifier(id, "Coding session ID")).sort();
  const snapshots = new Map<string, CodingActorRecord>();
  // Validate the entire selection before reading a single transcript.
  for (const id of sessionIds) {
    if (options?.authorize && !options.authorize(id)) continue;
    const actor = (await actors.get(id)).actor;
    if (!matchesCodingWorkspace(actor, id, project, scopeId)) {
      throw new Error(`Session ${id} is outside the authorized Coding project workspace`);
    }
    if (options ? idle(actor, options) : actor.status === "TERMINATED") snapshots.set(id, actor);
    else if (!options) throw new Error(`Session ${id} is not closed (TERMINATED)`);
  }

  let redactions = 0;
  let records = 0;
  const sessions = [];
  const cutoffs: SessionExportCutoff[] = [];
  for (const [id, before] of snapshots) {
    const collector = createCollector();
    let after = options?.after.get(id) ?? 0;
    let head: string | null | undefined;
    let upper: number | undefined;
    let changed = false;
    for (;;) {
      if (options?.authorize && !options.authorize(id)) { changed = true; break; }
      const page = await actors.entries({ actor_id: id, after_seq: after, limit: 16,
        ...(head ? { head_entry_id: head } : {}) });
      if (page.actor_id !== id) throw new Error("Coding evidence stream changed actors");
      if (options && page.cp_seq !== before.latest_cp_seq) {
        changed = true;
        break;
      }
      head ??= page.head_entry_id;
      upper ??= page.actor_last_entry_seq;
      if (!page.entries.length) break;
      for (const entry of page.entries) {
        if (entry.actor_id !== id || entry.entry_seq <= after || entry.entry_seq > upper || ++records > MAX_RECORDS) {
          throw new Error("Coding export exceeded its record limit or has invalid pagination");
        }
        collector.push(entry);
        after = entry.entry_seq;
      }
      if (after === upper) break;
    }
    const selected = collector.result();
    if (options) {
      if (changed || (options.authorize && !options.authorize(id)) || !selected.turns.length || (before.status === "PARKED" && selected.active)) continue;
      const { actor: current } = await actors.get(id);
      if ((options.authorize && !options.authorize(id)) || !matchesCodingWorkspace(current, id, project, scopeId) || !idle(current, options) ||
          current.status !== before.status || current.latest_cp_seq !== before.latest_cp_seq ||
          current.last_channel_seq !== before.last_channel_seq || current.updated_at_ms !== before.updated_at_ms) continue;
    } else if (!selected.turns.length) {
      throw new Error(`Session ${id} has no completed Coding turns`);
    }
    redactions += selected.turns.reduce((sum, turn) => sum + turn.redactions, 0);
    const segments = selected.turns.map(({ task }) => ({ segment_id: task.turn_id, complete: true, turns: [task] }));
    cutoffs.push({ sessionId: id, upToEntrySeq: selected.turns.at(-1)!.end, segmentIds: segments.map(s => s.segment_id) });
    sessions.push({ session_id: id, segments });
  }
  const evidence = { format: "duya.dreaming.coding-export/v1", project_id: scopeId, sessions };
  if (Buffer.byteLength(JSON.stringify(evidence)) > MAX_EXPORT_BYTES) throw new Error("Coding export exceeds 2 MiB");
  return { evidence, cutoffs, redactions, digest: digest({ scopeId, sessionIds }) };
}
