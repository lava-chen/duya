import { expect, it } from "vitest";
import type { ChannelMessage } from "@duya-ai/protocol";
import type { CodingControlState } from "../../protocol.js";
import { childReportEntry, delegatedTask, readReceipt, recordSpawns, terminalResult, waitResult } from "./subagent-inbox.js";

const actorId = "act_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const msg = {
  seq: 3, priority: "control", sender: { kind: "system", id: "kernel" },
  idempotency_key: `child_exited:${actorId}`,
  payload: { kind: "child_exited", child_actor_id: actorId, status: "TERMINATED",
    result: { kind: "coding.subagent_result", status: "completed", summary: "found it" } },
} as ChannelMessage;

it("accepts only the Kernel-authored terminal envelope and does not treat a bare exit as success", () => {
  expect(readReceipt(msg)).toEqual({ actorId, receipt: { status: "completed", summary: "found it" } });
  expect(readReceipt({ ...msg, sender: { kind: "actor", id: actorId } })).toBeUndefined();
  expect(readReceipt({ ...msg, payload: { kind: "child_exited", child_actor_id: actorId, status: "TERMINATED" } }))
    .toEqual({ actorId, receipt: { status: "stopped" } });
});

it("binds successful spawn results to the exact active turn", () => {
  const state = { activeTurnId: "turn-1" } as CodingControlState;
  expect(recordSpawns(state, [
    { toolCallId: "spawn", toolName: "spawn_agent", ok: true, output: { actorId } },
  ]).subagentInbox?.children).toEqual({ [actorId]: "turn-1" });
  expect(recordSpawns(state, [
    { toolCallId: "spawn", toolName: "other", ok: true, output: { actorId } },
  ])).toBe(state);
});

it("uses a bounded tool result rather than a synthetic user message", () => {
  const result = terminalResult([{ type: "thinking", text: "private" }, { type: "text", text: "x".repeat(4000) }], false);
  expect(result).toMatchObject({ status: "completed", summary: "x".repeat(2000) });
  expect(waitResult("wait-call", actorId, { status: "completed", summary: "found it" })).toMatchObject({
    kind: "conversation.tool_result", data: { toolCallId: "wait-call", ok: true },
  });
  expect(delegatedTask({ ...msg, seq: 1, idempotency_key: "init:spawn", sender: { kind: "client", id: "client" } },
    { delegatedCodingTask: true })).toBe(false);
});

it("attributes the report to the verified child and exact assignment", () => {
  const state = { childAgents: { [actorId]: {
    taskId: "current", name: "Composer reviewer", taskBrief: "Check the picker", role: "reviewer", mode: "reusable",
  } } } as unknown as CodingControlState;
  const message = { ...msg, sender: { kind: "actor", id: actorId }, correlation_id: "current",
    idempotency_key: "subagent-result:current",
    payload: {kind:"coding.subagent_result", result: {task_id:"current", status:"completed",
      summary:"Reviewed.", name:"Not the real sender", child_actor_id:"other"}} } as ChannelMessage;
  expect(childReportEntry(message,state)).toMatchObject({ kind:"coding.subagent_report",
    data:{child_actor_id:actorId, task_id:"current", name:"Composer reviewer", taskBrief:"Check the picker", summary:"Reviewed."}});
  expect(childReportEntry({...message,correlation_id:"previous"},state)).toBeUndefined();
  expect(childReportEntry({...message,sender:{kind:"actor",id:"other"}},state)).toBeUndefined();
});
