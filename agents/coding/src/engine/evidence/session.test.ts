import { expect, test } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { codingEvidenceProjection } from "./session.js";

test("selects only explicit user-visible text in completed Coding turns", () => {
  const selector = codingEvidenceProjection();
  let entry_seq = 0;
  const write = (kind: string, detail: object, turnId = "turn-1") => {
    const n = ++entry_seq;
    selector.push({ entry_seq: n, entry_id: "entry-" + n, kind, created_at_ms: n,
      data: { kind, turnId, ...detail } } as StateEntryRecord);
  };
  const user = (text: string) => write("conversation.user_msg", {
    content: [{ type: "text", text }, { type: "image", text: "attachment" }],
  });
  const answer = (text: string) => write("conversation.assistant_turn", {
    content: [{ type: "text", text }, { type: "thinking", text: "reasoning" }], stopReason: "end_turn",
  });
  write("coding.turn_state", { status: "streaming" });
  user("failed turn");
  write("coding.turn_state", { status: "failed" });
  write("coding.turn_state", { status: "streaming" });
  user("project preference");
  answer("interim draft");
  write("conversation.tool_result", { content: [{ type: "text", text: "tool secret" }] });
  write("coding.turn_state", { status: "completed" });
  answer("confirmed preference");
  expect(selector.complete().map(turn => turn.entries.map(entry => entry.text))).toEqual([
    ["project preference", "confirmed preference"],
  ]);
});
