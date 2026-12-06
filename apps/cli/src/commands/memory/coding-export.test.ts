import type { ActorRecord, ActorStatus, StateEntryRecord } from "@duya/protocol";
import { createLocalWorkspaceBinding } from "@duya/client";
import { expect, it, vi } from "vitest";
import { collectCodingEvidence } from "./coding-export.js";
import type { HostMemoryProject } from "./host-project.js";

const workspace = "/repo/authorized";
const project: HostMemoryProject = { workspace, database: "/data/p.sqlite", directory: "/data",
  scope: { kind: "project", owner: "local", project: "p" } };
const actor = (id: string, status: ActorStatus = "TERMINATED", cwd = workspace) => ({
  actor_id: id, status, harness_spec: { type: "template", name: "duya-coding" },
  metadata: { protocol: "duya.coding/v1" }, mounts: [],
  environment: createLocalWorkspaceBinding(cwd),
}) satisfies Pick<ActorRecord,
  "actor_id" | "harness_spec" | "metadata" | "environment" | "mounts" | "status">;
const entry = (seq: number, kind: string, data: object): StateEntryRecord => ({
  entry_id: `e${seq}`, actor_id: "session", entry_seq: seq, created_at_ms: 1796515200000, parent_id: seq > 1 ? `e${seq - 1}` : null,
  kind, data: { kind, ...data },
});
const secret = "sk-proj-test-token-123456789012345";
const token = "bearer-token-123456";
const envSecret = "my-password";
const pem = "key-body";
it("retains only completed turns, safe message types and stable evidence IDs", async () => {
  const rows = [
    entry(1, "coding.turn_state", { turnId: "turn", status: "streaming" }),
    entry(2, "conversation.user_msg", { turnId: "turn", content: [
      { type: "text", text: `Do the task with ${secret} and Bearer ${token}. DB_PASSWORD=${envSecret}\n-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----` },
      { type: "blob_ref", name: "PRIVATE_ATTACHMENT", uri: "blob:contents" },
    ] }),
    entry(3, "conversation.tool_result", { toolName: "bash", ok: false, output: "RAW_TOOL_LOG".repeat(4096), error: "PRIVATE_ERROR" }),
    entry(4, "coding.turn_state", { turnId: "turn", status: "completed" }),
    entry(5, "conversation.assistant_turn", { turnId: "turn", content: [{ type: "text", text: "Completed the task." }] }),
    entry(6, "coding.turn_state", { turnId: "next", status: "streaming" }),
    entry(7, "conversation.user_msg", { turnId: "next", content: [{ type: "text", text: "INCOMPLETE" }] }),
  ];
  const actors = {
    get: async () => ({ actor: actor("session") }),
    entries: vi.fn(async ({ after_seq }: { after_seq?: number | null }) => ({
      actor_id: "session", entries: rows.filter(row => row.entry_seq > (after_seq ?? 0)).slice(0, 3),
      actor_last_entry_seq: rows.length, cp_seq: 5, head_entry_id: "e7", base_entry_id: null,
    })),
  };
  const result = await collectCodingEvidence(actors, project, "scope", ["session"]);
  expect(result.redactions).toBe(4);
  const text = JSON.stringify(result.evidence);
  for (const forbidden of [secret, token, envSecret, pem, "INCOMPLETE", "PRIVATE_ATTACHMENT", "RAW_TOOL_LOG", "PRIVATE_ERROR"]) {
    expect(text).not.toContain(forbidden);
  }
  expect(result.evidence.sessions[0]?.segments[0]?.turns[0]?.entries.map(e => e.entry_id)).toEqual(["e2", "e3", "e5"]);
  expect(text).toContain("Tool bash failed.");
  expect(actors.entries).toHaveBeenCalledTimes(3);
});

it.each([
  actor("bad", "PARKED"),
  actor("bad", "TERMINATED", "/repo/other"),
  { ...actor("bad"), metadata: { protocol: "duya.coding/v1", duya_memory_scope: "wrong-owner" } },
])(
  "rejects nonterminal or cross-workspace actors before fetching any transcript", async bad => {
    const entries = vi.fn();
    const actors = { get: async (id: string) => ({ actor: id === "bad" ? bad : actor(id) }), entries };
    await expect(collectCodingEvidence(actors, project, "scope", ["allowed", "bad"])).rejects.toThrow(/not closed|outside/);
    expect(entries).not.toHaveBeenCalled();
  },
);
