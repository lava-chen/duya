import type { StateEntryRecord } from "@duya-ai/protocol";
import { object } from "./project-store.js";

export const MAX_EVIDENCE_BRIEF_CHARS = 8_000;

const MAX_COMMAND_SAMPLE_CHARS = 160;
const MAX_FAILED_SAMPLES = 5;
const MAX_EVENT_COMMAND_CHARS = 160;
const MAX_PATH_CHARS = 256;

const MUTATING_FILE_TOOLS = new Set([
  "write",
  "edit",
  "apply_patch",
  "write_file",
  "edit_file",
  "create_file",
  "delete_file",
  "remove_file",
  "move_file",
  "rename_file",
  "patch",
  "str_replace",
  "str_replace_editor",
  "rm",
  "mv",
  "rename",
]);

const SHELL_TOOLS = new Set(["bash", "run_shell", "shell"]);

export interface IndexedToolEvent {
  readonly provenance: "worker_session";
  readonly sequence: number;
  readonly toolCallId?: string;
  readonly name: string;
  readonly paths?: string[];
  readonly command?: string;
  readonly status: "ok" | "error" | "unknown";
}

export interface WorkerEvidenceBrief {
  readonly version: 1;
  readonly events: IndexedToolEvent[];
  readonly actualTouchedPaths: string[];
  readonly commandSummary: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly failedSamples: string[];
  };
  readonly coverage: {
    readonly scannedEntries: number;
    readonly totalToolEvents: number;
    readonly truncated: boolean;
  };
}

function clipText(value: string, maxChars: number): { text: string; clipped: boolean } {
  if (value.length <= maxChars) return { text: value, clipped: false };
  if (maxChars <= 3) return { text: value.slice(0, maxChars), clipped: true };
  return { text: `${value.slice(0, maxChars - 3)}...`, clipped: true };
}

function orderEntriesChronologically(entries: readonly StateEntryRecord[]): StateEntryRecord[] {
  const indexed = entries.map((entry, index) => ({ entry, index }));
  indexed.sort((a, b) => {
    const seqA = a.entry.entry_seq;
    const seqB = b.entry.entry_seq;
    // Preserve input order when minimal entries omit numeric entry_seq.
    if (typeof seqA === "number" && Number.isFinite(seqA) && typeof seqB === "number" && Number.isFinite(seqB) && seqA !== seqB) {
      return seqA - seqB;
    }
    return a.index - b.index;
  });

  const seenIds = new Set<string>();
  const ordered: StateEntryRecord[] = [];
  for (const { entry } of indexed) {
    if (typeof entry.entry_id === "string" && entry.entry_id.length > 0) {
      if (seenIds.has(entry.entry_id)) continue;
      seenIds.add(entry.entry_id);
    }
    ordered.push(entry);
  }
  return ordered;
}

function scopeEntriesToJob(entries: readonly StateEntryRecord[], jobId?: string): readonly StateEntryRecord[] {
  if (!jobId) return entries;
  // Scan from the end so we match the same assignment boundary as readWorkerEvidence.
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.kind === "conversation.user_msg" && object(entry.data).delegationTaskId === jobId) {
      return entries.slice(index);
    }
  }
  return entries;
}

function toolResultStatus(data: Record<string, unknown>): "ok" | "error" | "unknown" {
  if (typeof data.ok === "boolean") return data.ok ? "ok" : "error";
  if (typeof data.isError === "boolean") return data.isError ? "error" : "ok";
  if (typeof data.is_error === "boolean") return data.is_error ? "error" : "ok";
  return "unknown";
}

function toolCallIdFromResult(data: Record<string, unknown>): string | undefined {
  if (typeof data.toolCallId === "string" && data.toolCallId.length > 0) return data.toolCallId;
  if (typeof data.toolUseId === "string" && data.toolUseId.length > 0) return data.toolUseId;
  return undefined;
}

function fitToBudget(brief: WorkerEvidenceBrief, maxChars: number): WorkerEvidenceBrief {
  const budget = Math.max(0, maxChars);
  if (JSON.stringify(brief).length <= budget) return brief;

  const base = {
    version: brief.version,
    actualTouchedPaths: brief.actualTouchedPaths,
    commandSummary: {
      total: brief.commandSummary.total,
      succeeded: brief.commandSummary.succeeded,
      failed: brief.commandSummary.failed,
      failedSamples: brief.commandSummary.failedSamples,
    },
    coverage: {
      scannedEntries: brief.coverage.scannedEntries,
      totalToolEvents: brief.coverage.totalToolEvents,
      truncated: true,
    },
  };

  // Prefer keeping the most recent tool events when trimming to fit the budget.
  const allEvents = brief.events;
  let low = 0;
  let high = allEvents.length;
  let bestEvents: IndexedToolEvent[] = [];
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const slice = allEvents.slice(allEvents.length - mid);
    const candidate: WorkerEvidenceBrief = { ...base, events: slice };
    if (JSON.stringify(candidate).length <= budget) {
      bestEvents = slice;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  let candidate: WorkerEvidenceBrief = { ...base, events: bestEvents };
  if (JSON.stringify(candidate).length <= budget) return candidate;

  // If metadata alone exceeds a tight budget, trim failed samples first, then paths.
  const failedSamples = [...base.commandSummary.failedSamples];
  while (failedSamples.length > 0 && JSON.stringify(candidate).length > budget) {
    failedSamples.pop();
    candidate = {
      ...candidate,
      commandSummary: { ...candidate.commandSummary, failedSamples },
    };
  }

  const actualTouchedPaths = [...base.actualTouchedPaths];
  while (actualTouchedPaths.length > 0 && JSON.stringify(candidate).length > budget) {
    actualTouchedPaths.pop();
    candidate = { ...candidate, actualTouchedPaths };
  }

  return candidate;
}

export function assembleWorkerEvidenceBrief(
  entries: readonly StateEntryRecord[],
  jobId?: string,
  maxChars = MAX_EVIDENCE_BRIEF_CHARS,
): WorkerEvidenceBrief {
  const ordered = orderEntriesChronologically(entries);
  const scoped = scopeEntriesToJob(ordered, jobId);

  const resultStatusByCallId = new Map<string, "ok" | "error" | "unknown">();
  for (const entry of scoped) {
    if (entry.kind !== "conversation.tool_result") continue;
    const data = object(entry.data);
    const callId = toolCallIdFromResult(data);
    if (!callId) continue;
    resultStatusByCallId.set(callId, toolResultStatus(data));
  }

  const events: IndexedToolEvent[] = [];
  const touchedPathSet = new Set<string>();
  const failedSamples: string[] = [];
  let shellTotal = 0;
  let shellSucceeded = 0;
  let shellFailed = 0;
  let sequence = 0;
  let truncated = false;

  for (const entry of scoped) {
    if (entry.kind !== "conversation.assistant_turn") continue;
    const data = object(entry.data);
    if (!Array.isArray(data.content)) continue;

    for (const block of data.content) {
      const row = object(block);
      if (row.type !== "tool_use" || typeof row.name !== "string" || row.name.length === 0) continue;

      const name = row.name;
      const normalizedName = name.toLowerCase();
      const toolCallId = typeof row.id === "string" && row.id.length > 0 ? row.id : undefined;
      const status = toolCallId ? (resultStatusByCallId.get(toolCallId) ?? "unknown") : "unknown";
      const input = object(row.input);
      sequence += 1;

      let paths: string[] | undefined;
      if (typeof input.path === "string" && input.path.length > 0) {
        const clippedPath = clipText(input.path, MAX_PATH_CHARS);
        if (clippedPath.clipped) truncated = true;
        paths = [clippedPath.text];
        // Record only confirmed mutating file calls so failed writes are never presented as touched.
        if (MUTATING_FILE_TOOLS.has(normalizedName) && status === "ok") {
          touchedPathSet.add(clippedPath.text);
        }
      }

      let command: string | undefined;
      if (SHELL_TOOLS.has(normalizedName)) {
        shellTotal += 1;
        if (status === "ok") shellSucceeded += 1;
        else if (status === "error") shellFailed += 1;

        if (typeof input.command === "string" && input.command.length > 0) {
          const clippedCommand = clipText(input.command, MAX_EVENT_COMMAND_CHARS);
          if (clippedCommand.clipped) truncated = true;
          command = clippedCommand.text;

          if (status === "error") {
            if (failedSamples.length < MAX_FAILED_SAMPLES) {
              const sample = clipText(input.command, MAX_COMMAND_SAMPLE_CHARS);
              if (sample.clipped) truncated = true;
              failedSamples.push(sample.text);
            } else {
              truncated = true;
            }
          }
        }
      }

      events.push({
        provenance: "worker_session",
        sequence,
        ...(toolCallId ? { toolCallId } : {}),
        name,
        ...(paths ? { paths } : {}),
        ...(command ? { command } : {}),
        status,
      });
    }
  }

  const brief: WorkerEvidenceBrief = {
    version: 1,
    events,
    actualTouchedPaths: [...touchedPathSet],
    commandSummary: {
      total: shellTotal,
      succeeded: shellSucceeded,
      failed: shellFailed,
      failedSamples,
    },
    coverage: {
      scannedEntries: scoped.length,
      totalToolEvents: events.length,
      truncated,
    },
  };

  return fitToBudget(brief, maxChars);
}
