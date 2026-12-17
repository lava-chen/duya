import { expect, it, vi } from "vitest";
import { encodeCodingInput, readSubmittedTurn, readTurnCompletion } from "@duya/agent-coding/presentation";
import { runPrintMode } from "./print.js";
import { runJsonMode } from "./json.js";

const codec = { encodeInput: encodeCodingInput, turnCompletion: readTurnCompletion, submittedTurn: readSubmittedTurn };

it.each(["print", "json"] as const)("%s waits for the submitted turn, not a parked actor or another turn", async mode => {
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let listener: (() => void) | undefined;
  const snapshot = { protocol: "duya.coding/v1", entries: [] as unknown[], pendingTraps: [] as Array<{ actor_id: string; trap_id: string; resource: string; action: string }>, ephemeralByCallId: {} };
  const session = {
    actorId: "a",
    store: { getSnapshot: () => snapshot, subscribe: (fn: () => void) => { listener = fn; return () => {}; } },
    send: async () => ({ seq: 7, actor_woken: true }), close: async () => {},
  };
  const host = { sessions: { openSession: async () => session } };
  const options = { host, codecs: new Map([[snapshot.protocol, codec]]), cwd: "/tmp", actorId: "a", grants: [], prompt: "go" } as never;
  let finished = false;
  try {
    const task = (mode === "print" ? runPrintMode(options) : runJsonMode(options)).then(() => { finished = true; });
    await vi.waitFor(() => expect(listener).not.toBeUndefined());
    await Promise.resolve();
    const push = (seq: number, data: Record<string, unknown>) => snapshot.entries.push({
      actor_id: "a", entry_id: `e${seq}`, entry_seq: seq, parent_id: null, created_at_ms: 0, kind: data.kind, data,
    });
    push(1, { kind: "conversation.user_msg", channelSeq: 7, turnId: "ours", content: [] });
    push(2, { kind: "coding.turn_state", turnId: "ours", status: "waiting_for_actors" });
    push(3, { kind: "coding.turn_state", turnId: "other", status: "completed" });
    push(4, { kind: "conversation.assistant_turn", turnId: "other", stopReason: "end_turn", content: [] });
    snapshot.pendingTraps.push({ actor_id: "child", trap_id: "trap", resource: "/fs", action: "write" });
    listener!();
    listener!();
    await Promise.resolve();
    expect(finished).toBe(false);
    if (mode === "print") expect(errors.mock.calls.filter(([line]) => String(line).includes("Approval required"))).toHaveLength(1);
    else expect(output.mock.calls.filter(([line]) => String(line).includes('"approvalActorId":"child"'))).toHaveLength(1);
    snapshot.pendingTraps.length = 0;
    push(5, { kind: "coding.turn_state", turnId: "ours", status: "completed" });
    push(6, { kind: "conversation.assistant_turn", turnId: "ours", stopReason: "end_turn", content: [{ type: "text", text: "done" }] });
    listener!();
    await task;
    expect(finished).toBe(true);
  } finally { output.mockRestore(); errors.mockRestore(); }
});
