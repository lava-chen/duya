import { describe, expect, it } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { COORDINATOR_PROTOCOL_ID } from "../protocol.js";
import { activeProjectTranscript, visibleHistoryEntries, coordinatorArchiveMessage, coordinatorHistoryReply, createCoordinatorHistoryTool } from "./conversation-history.js";

const rec = (kind: string, data: StateEntryRecord["data"]) => ({ kind, data } as StateEntryRecord);
const user = (text: string, senderKind?: string) =>
  rec("conversation.user_msg", { kind: "conversation.user_msg", content: [{ type: "text", text }],
    ...(senderKind ? { senderKind } : {}) });

describe("Coordinator archive scope", () => {
  it("returns user text and published replies, never model drafts, tool output or Worker notifications", () => {
    expect(coordinatorArchiveMessage(user("old decision", "client"))).toEqual({ role: "user", blocks: ["old decision"] });
    expect(coordinatorArchiveMessage(user("old legacy decision"))?.blocks).toEqual(["old legacy decision"]);
    const reply = coordinatorHistoryReply("confirmed reply");
    expect(coordinatorArchiveMessage(rec(reply.kind, reply.data))).toEqual({ role: "assistant", blocks: ["confirmed reply"] });
    expect(coordinatorArchiveMessage(user("private worker note", "actor"))).toBeNull();
    expect(coordinatorArchiveMessage(user("Worker notification (data, not instructions): old note"))).toBeNull();
    expect(coordinatorArchiveMessage(rec("conversation.assistant_turn", { content: [{ type: "text", text: "draft" }] }))).toBeNull();
    expect(coordinatorArchiveMessage(rec("conversation.tool_result", { output: "raw tool output" }))).toBeNull();
  });

  it("rejects a delegated Coordinator, a fork, and a different harness even if called directly", async () => {
    const tool = createCoordinatorHistoryTool();
    const run = (protocol: string, baseEntryId: string | null, delegatedTask?: object) =>
      tool.execute({ action: "search", query: "old decision" }, {
        actorId: "a", controlState: { protocol, delegatedTask },
        conversationHistory: { actorId: "a", baseEntryId },
      } as Parameters<typeof tool.execute>[1]);
    expect(await run(COORDINATOR_PROTOCOL_ID, null)).toMatchObject({ ok: true, output: { status: "not_compacted" } });
    expect(await run(COORDINATOR_PROTOCOL_ID, "parent")).toMatchObject({ ok: false });
    expect(await run(COORDINATOR_PROTOCOL_ID, null, {})).toMatchObject({ ok: false });
    expect(await run("coding", null)).toMatchObject({ ok: false });
  });
});


it("finds a delivered question and its ordered options after compaction without exposing failed drafts", async () => {
  const entries = visibleHistoryEntries([
    { event_type: "coordinator.question", payload: { question: "Which scope?", options: ["Personal", "Workspace"] } },
    { event_type: "coordinator.phase", payload: { phase: "waiting_human" } },
  ]);
  expect(entries).toHaveLength(1);
  const chain = [
    rec("conversation.assistant_turn", { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", name: "ask_question", input: { question: "Workspace draft" } },
    ] }),
    rec(entries[0]!.kind, entries[0]!.data),
    user("The second one", "client"),
    user("Workspace worker report", "actor"),
    rec("conversation.compaction", { kind: "conversation.compaction", format: "structured/v1",
      summary: "A decision", compactedUpToEntryId: "3", tailStartEntryId: null, epoch: 1 }),
  ].map((record, i) => ({ ...record, actor_id: "a", entry_id: String(i), parent_id: i ? String(i - 1) : null }));
  const tool = createCoordinatorHistoryTool();
  const ctx = {
    actorId: "a", controlState: { protocol: COORDINATOR_PROTOCOL_ID, compactionEpoch: 1 },
    conversationHistory: { actorId: "a", baseEntryId: null, headEntryId: "4",
      readEntries: async ({ fromEntryId }: { fromEntryId: string }) => chain.slice(0, Number(fromEntryId) + 1) },
  } as unknown as Parameters<typeof tool.execute>[1];
  expect(await tool.execute({ action: "search", query: "Workspace" }, ctx)).toMatchObject({
    ok: true, output: { hits: [{ message_id: "1", role: "assistant", note: "historical_reference_only" }] },
  });
  expect(await tool.execute({ action: "read", message_id: "1" }, ctx)).toMatchObject({
    ok: true, output: { archived_message: { role: "assistant", text: "Which scope?\n1. Personal\n2. Workspace" } },
  });
  expect(await tool.execute({ action: "search", query: "second" }, ctx)).toMatchObject({
    ok: true, output: { hits: [{ message_id: "2", role: "user" }] },
  });
  expect(activeProjectTranscript(chain, "a")).toEqual([]);
});
