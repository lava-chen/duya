export const CODING_PLAN_STATE = "coding.plan_state";
export const CODING_PLAN_TOOL = "submit_plan";

export type CodingPlanInput = { action: "start" } | { action: "approve"; revision: string };

/** Plan drafts are authoritative only within the current checkpointed activation. */
export function readPlanDraft(entries: readonly { entry_id: string; kind: string; data: unknown }[], epoch: string) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.kind !== "conversation.tool_result") continue;
    const data = entry.data as { toolName?: unknown; ok?: unknown; output?: { epoch?: unknown; markdown?: unknown } } | null;
    if (data?.toolName === CODING_PLAN_TOOL && data.ok === true &&
        data.output?.epoch === epoch && typeof data.output.markdown === "string") {
      return { revision: entry.entry_id, markdown: data.output.markdown };
    }
  }
}

export function readPlanReview(entries: readonly { entry_id: string; kind: string; data: unknown }[]) {
  const latest = [...entries].reverse().find(entry => entry.kind === CODING_PLAN_STATE);
  const state = latest?.data as { epoch?: unknown } | null | undefined;
  return typeof state?.epoch === "string"
    ? { active: true as const, draft: readPlanDraft(entries, state.epoch) }
    : { active: false as const };
}
