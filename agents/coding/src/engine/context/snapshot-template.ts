import type { ModelMessage } from "@duya/ai/schema";
import type { StateEntryRecord } from "@duya/protocol";
import type { CodingStateEntryData } from "../../protocol.js";
import { estimateTextTokens } from "./budget.js";

/**
 * Anchored, incremental snapshot instructions. Sections 1 and 4 are append/merge-only:
 * free-form summaries silently drop hard constraints and failed approaches after a few
 * rounds, which is the main cause of post-compaction retry loops.
 */
export const SNAPSHOT_SYSTEM_PROMPT = [
  "You maintain the structured working snapshot of a long-running coding agent session.",
  "You receive the PREVIOUS snapshot (may be empty) and NEW history that is being removed from the agent's context.",
  "Produce the UPDATED snapshot that merges both. The agent will continue working from this snapshot plus the most recent messages, so it must be self-sufficient.",
  "",
  "Output exactly these six markdown sections, in this order, and nothing else:",
  "## 1. Goal and hard constraints",
  "- Final deliverable in one sentence.",
  "- Every user requirement, red line and preference. Never weaken, paraphrase away, or drop an item from the previous snapshot.",
  "## 2. Completed milestones",
  "- Concrete actions already done and how they were verified, with exact file paths and commands.",
  "## 3. Key findings and exact references",
  "- Keep literals verbatim: file paths with line ranges, symbols, config keys, error codes, artifact/log paths.",
  "## 4. Failed attempts (never drop)",
  "- `approach` -> failed because `exact error/symptom` -> conclusion. Carry over every entry from the previous snapshot.",
  "## 5. Blockers and open questions",
  "- Unverified assumptions, pending questions, waiting dependencies.",
  "## 6. Immediate next step",
  "- What was in progress right at the cut, so the agent can resume seamlessly with the remaining recent messages.",
  "",
  "Rules: be dense and factual; prefer bullet points; do not invent facts; omit raw tool output that is already referenced by path; write 'none' for empty sections.",
].join("\n");

const TOOL_RESULT_CHAR_CAP = 1_500;
const PINNED_MESSAGE_CHAR_CAP = 2_000;

function capMiddle(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.4);
  const tail = cap - head;
  return `${text.slice(0, head)}\n…[${text.length - cap} chars omitted]…\n${text.slice(-tail)}`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/**
 * Flattens projected history into plain-text segments. Plain text (rather than
 * replayed `tool_use`/`tool_result` pairs) lets us chunk anywhere and keeps the
 * summarizer call free of provider tool-pairing validation.
 */
export function renderHistorySegments(messages: ReadonlyArray<ModelMessage>): string[] {
  const segments: string[] = [];
  for (const message of messages) {
    for (const block of message.content) {
      switch (block.type) {
        case "text":
          if (block.text.trim()) segments.push(`[${message.role}] ${block.text.trim()}`);
          break;
        case "tool_use":
          segments.push(`[assistant → tool ${block.name}] ${capMiddle(safeJson(block.input), 600)}`);
          break;
        case "tool_result":
          segments.push(
            `[tool result ${block.ok ? "ok" : "ERROR"}] ${capMiddle(block.content, TOOL_RESULT_CHAR_CAP)}`,
          );
          break;
        default:
          // Thinking/opaque/image blocks carry no durable facts for the snapshot.
          break;
      }
    }
  }
  return segments;
}

/** Bound each L2 chunk using the same estimate as the user-facing request. */
export function chunkSegments(segments: ReadonlyArray<string>, maxTokens: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let currentTokens = 0;
  const limit = Math.max(1, maxTokens);
  const separatorTokens = estimateTextTokens("\n\n");

  for (const raw of segments) {
    let segment = raw;
    if (estimateTextTokens(segment) > limit) {
      // ASCII character ratios do not bound CJK or other dense text.
      let retained = Math.min(raw.length, limit * 3);
      segment = "";
      while (retained >= 1) {
        const candidate = capMiddle(raw, retained);
        if (estimateTextTokens(candidate) <= limit) {
          segment = candidate;
          break;
        }
        retained = Math.floor(retained / 2);
      }
      if (!segment) segment = "*";
    }
    const tokens = estimateTextTokens(segment);
    if (currentTokens + separatorTokens + tokens > limit && current.length > 0) {
      chunks.push(current.join("\n\n"));
      current = [];
      currentTokens = 0;
    }
    currentTokens += (current.length ? separatorTokens : 0) + tokens;
    current.push(segment);
  }
  if (current.length > 0) chunks.push(current.join("\n\n"));
  return chunks;
}

export function buildSnapshotUserPrompt(previous: string, chunk: string, part?: { index: number; total: number }): string {
  const label = part && part.total > 1 ? ` (part ${part.index + 1} of ${part.total})` : "";
  return [
    "<previous_snapshot>",
    previous.trim() || "(empty)",
    "</previous_snapshot>",
    "",
    `<new_history${label}>`,
    chunk,
    "</new_history>",
    "",
    "Write the updated snapshot now.",
  ].join("\n");
}

function userText(data: CodingStateEntryData): string | null {
  if (data.kind !== "conversation.user_msg") return null;
  const text = data.content
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  return text.length > 0 ? capMiddle(text, PINNED_MESSAGE_CHAR_CAP) : null;
}

/**
 * Carries user messages verbatim across epochs (newest kept first when over budget).
 * Constraints stated by the user are the one thing a summary must never reinterpret.
 */
export function mergePinnedUserMessages(
  previous: ReadonlyArray<string>,
  folded: ReadonlyArray<StateEntryRecord>,
  maxTokens: number,
): string[] {
  const all = [...previous];
  for (const entry of folded) {
    const data = entry.data as CodingStateEntryData | null;
    if (!data || typeof data !== "object") continue;
    const text = userText(data);
    if (text) all.push(text);
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const tokens = estimateTextTokens(all[i]!);
    if (used + tokens > maxTokens) break;
    kept.unshift(all[i]!);
    used += tokens;
  }
  return kept;
}

/**
 * Circuit-breaker snapshot used when the summarizer fails: keeps the previous
 * snapshot and an index of everything that was folded, so nothing becomes
 * unreachable even though it is no longer summarized.
 */
export function buildDegradedSnapshot(
  previous: string,
  folded: ReadonlyArray<StateEntryRecord>,
  reason: string,
): string {
  const paths = new Set<string>();
  const commands: string[] = [];
  const artifacts = new Set<string>();
  const failures: string[] = [];
  for (const entry of folded) {
    const data = entry.data as CodingStateEntryData | null;
    if (!data || typeof data !== "object") continue;
    if (data.kind === "conversation.assistant_turn") {
      for (const block of data.content) {
        if (block.type !== "tool_use" || !block.input || typeof block.input !== "object") continue;
        const input = block.input as Record<string, unknown>;
        if (typeof input.path === "string") paths.add(input.path);
        if (typeof input.command === "string") commands.push(input.command.slice(0, 200));
      }
    } else if (data.kind === "conversation.tool_result") {
      if (data.offloadedPath) artifacts.add(data.offloadedPath);
      if (!data.ok) failures.push(`${data.toolName}: ${(data.error ?? "failed").slice(0, 200)}`);
    }
  }
  const list = (items: Iterable<string>, limit: number) => {
    const arr = [...items];
    const shown = arr.slice(-limit).map((s) => `- \`${s}\``);
    if (arr.length > limit) shown.unshift(`- …${arr.length - limit} earlier omitted`);
    return shown.length > 0 ? shown.join("\n") : "- none";
  };
  return [
    previous.trim() || "(no previous snapshot)",
    "",
    `## Folded history index (degraded: ${reason})`,
    `${folded.length} entries were removed from context without a summary.`,
    "### Files touched",
    list(paths, 60),
    "### Commands run",
    list(commands, 30),
    "### Saved outputs",
    list(artifacts, 30),
    "### Failures observed",
    list(failures, 30),
  ].join("\n");
}
