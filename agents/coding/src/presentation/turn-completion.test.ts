import { expect, it } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { readSubmittedTurn } from "./index.js";

function entry(seq: number, data: Record<string, unknown>): StateEntryRecord {
  return { actor_id: "a", entry_id: `e${seq}`, entry_seq: seq, parent_id: null, created_at_ms: 0,
    kind: data.kind as string, data: data as StateEntryRecord["data"] };
}

it("finishes only when the submitted turn has a durable terminal record", () => {
  const entries = [
    entry(1, { kind: "conversation.user_msg", channelSeq: 9, turnId: "current", content: [] }),
    entry(2, { kind: "coding.turn_state", turnId: "current", status: "waiting_for_actors" }),
    entry(3, { kind: "coding.turn_state", turnId: "other", status: "completed" }),
    entry(4, { kind: "conversation.assistant_turn", turnId: "other", stopReason: "end_turn", content: [] }),
  ];
  expect(readSubmittedTurn(entries, 9)).toBeUndefined();
  entries.push(entry(5, { kind: "coding.turn_state", turnId: "current", status: "completed" }));
  entries.push(entry(6, { kind: "conversation.assistant_turn", turnId: "current", stopReason: "end_turn", content: [] }));
  expect(readSubmittedTurn(entries, 9)).toMatchObject({ turnId: "current", status: "completed", assistant: { data: { turnId: "current" } } });
  expect(readSubmittedTurn(entries, 10)).toBeUndefined();
});
