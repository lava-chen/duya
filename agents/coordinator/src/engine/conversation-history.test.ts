import { describe, expect, it } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { COORDINATOR_PROTOCOL_ID } from "../protocol.js";
import { coordinatorArchiveMessage, coordinatorHistoryReply, createCoordinatorHistoryTool } from "./conversation-history.js";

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
