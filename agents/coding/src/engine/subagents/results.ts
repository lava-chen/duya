import type { StateEntryRecord, UsageTotals } from "@duya-ai/protocol";
import type { HarnessActors } from "@duya-ai/harness-sdk";

export interface SubagentResult {
  task_id: string;
  status: "completed" | "failed" | "cancelled" | "budget_exhausted";
  summary: string;
  failure_code?: string;
  changed_files: string[];
  verification: string[];
  artifacts: string[];
  open_questions: string[];
  usage?: UsageTotals;
}

const MAX_SUMMARY_CHARS = 4_000;
const MAX_DETAIL_ITEMS = 20;
const MAX_DETAIL_CHARS = 250;
const MAX_CHILD_ENTRY_PAGES = 3;

function entryData(entry: StateEntryRecord | undefined) {
  return entry?.data && typeof entry.data === "object" && !Array.isArray(entry.data) ? entry.data : null;
}

/** Interpret a structured answer when available, retaining plain text as a summary otherwise. */
export function resultFromAssistant(taskId: string, text: string): SubagentResult {
  let value: unknown;
  const candidate = text.trim();
  if (candidate.length <= 128 * 1024) {
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(candidate);
    try { value = JSON.parse(fenced?.[1] ?? candidate); } catch { value = null; }
  }
  const data = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const strings = (key: string): string[] => Array.isArray(data[key])
    ? (data[key] as unknown[]).slice(0, MAX_DETAIL_ITEMS)
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.slice(0, MAX_DETAIL_CHARS)) : [];
  const summary = (typeof data.summary === "string" && data.summary.trim() ? data.summary : text)
    .slice(0, MAX_SUMMARY_CHARS);
  return { task_id: taskId, status: "completed", summary,
    changed_files: strings("changed_files"), verification: strings("verification"),
    artifacts: strings("artifacts"), open_questions: strings("open_questions") };
}

/** Only accept committed results for the requested task; never reuse a previous task's receipt. */
export function findSubagentResult(
  entries: readonly StateEntryRecord[],
  taskId: string,
): SubagentResult | null {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.kind !== "coding.subagent_result" || !entry.data ||
        typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
    const data = entry.data;
    if (data.task_id !== taskId || typeof data.summary !== "string" ||
        !["completed", "failed", "cancelled", "budget_exhausted"].includes(String(data.status))) continue;
    const fields = [data.changed_files, data.verification, data.artifacts, data.open_questions];
    if (!fields.every((field) => Array.isArray(field) && field.every((item) => typeof item === "string"))) continue;
    const usage = data.usage;
    if (usage !== undefined && (!usage || typeof usage !== "object" || Array.isArray(usage) ||
        !["input_tokens", "output_tokens", "cost_micros_usd", "invocations", "read_bytes"]
          .every((key) => typeof usage[key] === "number"))) continue;
    return {
      task_id: taskId,
      status: data.status as SubagentResult["status"],
      summary: data.summary,
      ...(typeof data.failure_code === "string" ? { failure_code: data.failure_code } : {}),
      changed_files: data.changed_files as string[],
      verification: data.verification as string[],
      artifacts: data.artifacts as string[],
      open_questions: data.open_questions as string[],
      ...(usage ? { usage: usage as UsageTotals } : {}),
    };
  }
  return null;
}

/** Read through the Kernel's supervised-child boundary, including for failures. */
export async function recoverSubagentResult(
  actors: Pick<HarnessActors, "entries">,
  childActorId: string,
  taskId: string,
  failure: { status: Exclude<SubagentResult["status"], "completed">; reason: string; usage?: UsageTotals },
): Promise<SubagentResult> {
  const snapshot = await actors.entries({
    actor_id: childActorId, head_entry_id: null, after_seq: null, limit: 100,
  });
  let entries = snapshot.entries;
  const isTaskStart = (entry: StateEntryRecord) => entry.kind === "conversation.user_msg" &&
    entryData(entry)?.delegationTaskId === taskId;
  for (let pages = 1; pages <= MAX_CHILD_ENTRY_PAGES; pages++) {
    const committed = findSubagentResult(entries, taskId);
    if (committed) return committed;
    if (pages === MAX_CHILD_ENTRY_PAGES || entries.some(isTaskStart)) break;
    const first = entries[0];
    if (!first?.parent_id || first.entry_id === snapshot.base_entry_id) break;
    const older = await actors.entries({
      actor_id: childActorId, head_entry_id: first.parent_id, after_seq: null, limit: 100,
    });
    if (older.entries.length === 0 || older.entries[0]?.entry_id === first.entry_id) break;
    entries = [...older.entries, ...entries];
  }
  const taskStart = [...entries].reverse().find(isTaskStart);
  const turnId = entryData(taskStart)?.turnId;
  const lastAssistant = typeof turnId === "string"
    ? [...entries].reverse().find((entry) => entry.kind === "conversation.assistant_turn" &&
      entryData(entry)?.turnId === turnId)
    : undefined;
  const content = entryData(lastAssistant)?.content;
  const text = Array.isArray(content) ? content.flatMap((block) => {
    if (!block || typeof block !== "object" || Array.isArray(block)) return [];
    return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("\n").slice(0, MAX_SUMMARY_CHARS) : "";
  const lastFailure = typeof turnId === "string" ? [...entries].reverse().find(entry => {
    if (entry.kind !== "common.system_note") return false;
    const detail = entryData(entry)?.detail;
    return detail && typeof detail === "object" && !Array.isArray(detail) && detail.turnId === turnId && typeof detail.code === "string";
  }) : undefined;
  const detail = entryData(lastFailure)?.detail;
  const failureCode = detail && typeof detail === "object" && !Array.isArray(detail) && typeof detail.code === "string" ? detail.code : undefined;
  const terminal = snapshot.terminal_reason;
  const terminalData = terminal && typeof terminal === "object" && !Array.isArray(terminal) ? terminal : null;
  const terminalReason = typeof terminalData?.reason === "string" ? terminalData.reason : null;
  const status = terminalReason === "budget_exhausted" ? "budget_exhausted"
    : terminalReason === "cancelled" || terminalReason === "kill_requested" || terminalReason === "parent_cascade_kill" ? "cancelled" : failure.status;
  const reason = terminal ? `${failure.reason}: ${JSON.stringify(terminal).slice(0, 500)}` : failure.reason;
  return {
    task_id: taskId,
    status,
    summary: (text ? `${reason}\n${text}` : reason).slice(0, MAX_SUMMARY_CHARS),
    ...(failureCode ? { failure_code: failureCode } : {}),
    changed_files: [], verification: [], artifacts: [], open_questions: [],
    ...(snapshot.usage ?? failure.usage ? { usage: snapshot.usage ?? failure.usage } : {}),
  };
}
