import type { CommonSystemNoteEntry, DraftEntryInput } from "../shared.js";
import type { CodingPendingToolCall } from "../../protocol.js";

/**
 * Coding Agent's own system notice builders (owned by `@duya/agent-coding`,
 * supplied by the Coding runtime).
 */
export function buildCancelCleanupEntries(
  pendingCalls: ReadonlyArray<CodingPendingToolCall>,
  sourceCallId: string | undefined,
  detail: unknown,
): DraftEntryInput[] {
  const entries: DraftEntryInput[] = pendingCalls.map((tc) => ({
    kind: "conversation.tool_result",
    data: {
      kind: "conversation.tool_result",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      ok: false,
      output: null,
      error: "cancelled",
    },
  }));
  const note: CommonSystemNoteEntry = {
    kind: "common.system_note",
    ...(sourceCallId ? { sourceCallId } : {}),
    reason: "cancelled",
    detail,
  };
  entries.push({ kind: "common.system_note", data: note });
  return entries;
}

export function buildStaleSteerNote(detail: {
  channelSeq: number;
  expectedTurnId: string | undefined;
  activeTurnId: string | null;
}): DraftEntryInput {
  const note: CommonSystemNoteEntry = {
    kind: "common.system_note",
    reason: "stale_steer",
    detail,
  };
  return { kind: "common.system_note", data: note };
}

export function buildTrapDeniedNote(trapId: string, toolName: string): DraftEntryInput {
  const note: CommonSystemNoteEntry = {
    kind: "common.system_note",
    reason: "trap_denied",
    detail: { trapId, toolName },
  };
  return { kind: "common.system_note", data: note };
}

export function buildUnresolvedEffectNote(detail: {
  idempotencyKey: string;
  resource: string;
  action: string;
  resolution: import("@duya-ai/protocol").EffectResolution;
}): DraftEntryInput {
  const note: CommonSystemNoteEntry = {
    kind: "common.system_note",
    reason: "unknown_effect",
    detail,
  };
  return { kind: "common.system_note", data: note };
}
