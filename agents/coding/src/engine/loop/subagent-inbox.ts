import type { ChannelMessage, JsonValue } from "@duya-ai/protocol";
import type { CodingControlState, CodingInboxItem, CodingSubagentReceipt as SubagentReceipt } from "../../protocol.js";
import type { DraftEntryInput, ToolExecResult } from "../shared.js";

export const SUBAGENT_WAIT_TOOL = "wait_agent";
export const SUBAGENT_WAIT_REASON = "coding.await_subagent";

const childId = /^act_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function waitTarget(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || !("actorId" in input)) return undefined;
  return typeof input.actorId === "string" && childId.test(input.actorId) ? input.actorId : undefined;
}

export function delegatedTask(msg: ChannelMessage, payload: Record<string, unknown>): boolean {
  return msg.seq === 1 && msg.sender?.kind === "actor" &&
    msg.idempotency_key.startsWith("init:") && payload.delegatedCodingTask === true;
}

export function recordSpawns(state: CodingControlState, toolResults: readonly ToolExecResult[]): CodingControlState {
  if (!state.activeTurnId) return state;
  const inbox = state.subagentInbox;
  let children = inbox?.children;
  for (const result of toolResults) {
    if (result.toolName !== "spawn_agent" || !result.ok) continue;
    const actorId = waitTarget(result.output);
    if (actorId) children = { ...children, [actorId]: state.activeTurnId };
  }
  if (children === inbox?.children) return state;
  return { ...state, subagentInbox: { ...inbox, children } };
}

export function readReceipt(msg: ChannelMessage): { actorId: string; receipt: SubagentReceipt } | undefined {
  if (msg.priority !== "control" || msg.sender.kind !== "system" || msg.sender.id !== "kernel" ||
      !msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload)) return;
  const p = msg.payload;
  const actorId = p.child_actor_id;
  if (p.kind !== "child_exited" || typeof actorId !== "string" || !childId.test(actorId) ||
      msg.idempotency_key !== `child_exited:${actorId}`) return;
  const result = p.result;
  if (result && typeof result === "object" && !Array.isArray(result) && result.kind === "coding.subagent_result" &&
      (result.status === "completed" || result.status === "failed") && typeof result.summary === "string") {
    return { actorId, receipt: { status: result.status, summary: result.summary.slice(0, 2000) } };
  }
  return { actorId, receipt: { status: p.status === "FAILED" ? "failed" : "stopped" } };
}

export function subagentInboxEntry(
  actorId: string,
  receipt: SubagentReceipt,
  atMs: number,
): DraftEntryInput {
  const data = {
    kind: "coding.inbox.item",
    id: `subagent:${actorId}`,
    source: "subagent",
    status: receipt.status === "completed" ? "succeeded" : receipt.status === "failed" ? "failed" : "unknown",
    label: `Sub-agent ${actorId.slice(-6)}`,
    ...(receipt.summary ? { detail: receipt.summary } : {}),
    atMs,
  } satisfies CodingInboxItem;
  return { kind: data.kind, data };
}

export function waitResult(toolCallId: string, actorId: string | undefined, receipt?: SubagentReceipt): DraftEntryInput {
  const error = !actorId ? "wait_agent requires a child started by this turn." :
    !receipt ? "The child belongs to another turn or is not known." :
    receipt.status !== "completed" ? `Child task ${receipt.status}.` : undefined;
  return {
    kind: "conversation.tool_result",
    data: { kind: "conversation.tool_result", toolCallId, toolName: SUBAGENT_WAIT_TOOL,
      ok: !error, output: receipt ? { actorId, ...receipt } : null, ...(error ? { error } : {}) },
  };
}

export function terminalResult(content: readonly { type: string; text?: string }[], stopped: boolean): JsonValue {
  const summary = content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n").trim().slice(0, 2000);
  return { kind: "coding.subagent_result", status: stopped || !summary ? "failed" : "completed",
    summary: summary || "Child returned no final answer." };
}
