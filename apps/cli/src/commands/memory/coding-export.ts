import { digest, identifier } from "@duya/agent-dreaming/model";
import { redactCredentials } from "@duya/agent-dreaming/redact";
import type { KernelClient } from "@duya/client-sdk";
import type { ActorRecord, StateEntryRecord } from "@duya/protocol";
import { MEMORY_SCOPE_METADATA, type HostMemoryProject } from "./host-project.js";

type CodingActorRecord = Pick<ActorRecord,
  "actor_id" | "harness_spec" | "metadata" | "environment" | "mounts" | "status">;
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

function authorize(actor: CodingActorRecord, sessionId: string, project: HostMemoryProject, scopeId: string) {
  const binding = actor.environment;
  const metadata = object(actor.metadata);
  const scope = metadata?.[MEMORY_SCOPE_METADATA];
  if (actor.actor_id !== sessionId || actor.harness_spec.type !== "template" || actor.harness_spec.name !== "duya-coding" ||
      metadata?.protocol !== "duya.coding/v1" || (scope !== undefined && scope !== scopeId) ||
      binding?.environment.kind !== "local" ||
      binding.workspace.cwd !== project.workspace || binding.workspace.roots.length !== 1 ||
      binding.workspace.roots[0]?.path !== project.workspace ||
      actor.mounts.some(mount => mount.virtual_path === "/workspace" && mount.host_path !== project.workspace)) {
    throw new Error(`Session ${sessionId} is outside the authorized Coding project workspace`);
  }
  if (actor.status !== "TERMINATED") throw new Error(`Session ${sessionId} is not closed (TERMINATED)`);
}

type SafeEntry = { entry_id: string; text: string; observed_at: string };
type Task = { turn_id: string; complete: true; entries: SafeEntry[] };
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
  const turns: Task[] = [];
  let current: Task | undefined;
  let completed = false;
  let redactions = 0;
  let size = 0;
  const push = (entry: StateEntryRecord) => {
    const data = object(entry.data);
    if (!data || data.kind !== entry.kind) return;
    const turnId = data.turnId;
    if (entry.kind === "coding.turn_state" && typeof turnId === "string") {
      if (data.status === "streaming" && current?.turn_id !== turnId) {
        current = { turn_id: identifier(turnId, "Coding turn ID"), complete: true, entries: [] };
        completed = false;
      } else if (current && current.turn_id === turnId) {
        if (data.status === "completed") completed = true;
        if (data.status === "failed" || data.status === "cancelled") current = undefined;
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
      if (current.entries.length) turns.push(current);
      current = undefined;
    }
  };
  return { push, result: () => ({ turns, redactions }) };
}

export async function collectCodingEvidence(actors: ActorReader, project: HostMemoryProject, scopeId: string, ids: string[]) {
  if (ids.length === 0 || ids.length > MAX_SESSIONS || new Set(ids).size !== ids.length) {
    throw new Error("Explicitly select 1–10 unique closed Coding session IDs");
  }
  const sessionIds = ids.map(id => identifier(id, "Coding session ID")).sort();
  // Validate the entire selection before reading a single transcript.
  for (const id of sessionIds) authorize((await actors.get(id)).actor, id, project, scopeId);

  let redactions = 0;
  let records = 0;
  const sessions = [];
  for (const id of sessionIds) {
    const collector = createCollector();
    let after = 0;
    for (;;) {
      const page = await actors.entries({ actor_id: id, after_seq: after, limit: 16 });
      if (page.actor_id !== id) throw new Error("Coding evidence stream changed actors");
      if (!page.entries.length) break;
      for (const entry of page.entries) {
        if (entry.actor_id !== id || entry.entry_seq <= after || ++records > MAX_RECORDS) {
          throw new Error("Coding export exceeded its record limit or has invalid pagination");
        }
        collector.push(entry);
        after = entry.entry_seq;
      }
      if (after === page.actor_last_entry_seq) break;
    }
    const selected = collector.result();
    if (!selected.turns.length) throw new Error(`Session ${id} has no completed Coding turns`);
    redactions += selected.redactions;
    sessions.push({ session_id: id, segments: [{ segment_id: "coding-tasks", complete: true, turns: selected.turns }] });
  }
  const evidence = { format: "duya.dreaming.coding-export/v1", project_id: scopeId, sessions };
  if (Buffer.byteLength(JSON.stringify(evidence)) > MAX_EXPORT_BYTES) throw new Error("Coding export exceeds 2 MiB");
  return { evidence, redactions, digest: digest({ scopeId, sessionIds }) };
}
