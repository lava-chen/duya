import type { ContentBlock, ModelMessage } from "@duya/ai/schema";
import type { StateEntryRecord } from "@duya-ai/protocol";
import {
  CODING_RUNTIME_CONTEXT_ENTRY,
  type CodingCompactionEntry,
  type CodingRuntimeContextEntry,
  type CodingStateEntryData,
} from "../../protocol.js";
import {
  artifactPathFor,
  DEFAULT_MIN_MASK_TOKENS,
  renderMaskedToolResult,
  renderToolResultText,
  shouldMaskToolResult,
} from "./observation-mask.js";

export interface CodingProjectionOptions {
  /** L1 watermark: tool results strictly before this entry are candidates for masking. */
  readonly maskBeforeEntryId?: string | null;
  readonly minMaskTokens?: number;
  /** Names of read-only (idempotent) tools whose masked output can simply be re-queried. */
  readonly readOnlyTools?: ReadonlySet<string>;
  /** Artifact root + actor id used to point masked non-rerunnable outputs at their saved log. */
  readonly artifactDir?: string;
  readonly actorId?: string;
  /** Skip the snapshot block and the trailing cache hint (used to render history for the summarizer). */
  readonly historyOnly?: boolean;
}

const DEFAULT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "glob"]);

function pushMergedMessage(
  messages: ModelMessage[],
  role: "user" | "assistant",
  blocks: ContentBlock[],
  allowMerge = true,
): void {
  if (blocks.length === 0) return;
  const last = messages[messages.length - 1];
  if (allowMerge && last && last.role === role) {
    last.content.push(...blocks);
  } else {
    messages.push({ role, content: [...blocks] });
  }
}

export function renderSnapshotText(data: CodingCompactionEntry): string {
  const attrs = data.epoch !== undefined ? ` epoch="${data.epoch}"` : "";
  const parts = [`<coding_context_summary${attrs}>`, data.summary.trim()];
  const pinned = data.pinnedUserMessages ?? [];
  if (pinned.length > 0) {
    parts.push("", "## User messages (verbatim, oldest first)");
    for (const msg of pinned) parts.push(`- ${msg.replace(/\n/g, "\n  ")}`);
  }
  parts.push("</coding_context_summary>");
  return parts.join("\n");
}

export function asCompactionEntry(data: unknown): CodingCompactionEntry | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (record.kind !== "conversation.compaction" || typeof record.summary !== "string") {
    return null;
  }
  return record as unknown as CodingCompactionEntry;
}

export function asRuntimeContextEntry(entry: StateEntryRecord): CodingRuntimeContextEntry | null {
  const data = entry.data;
  if (entry.kind !== CODING_RUNTIME_CONTEXT_ENTRY || !data || typeof data !== "object" ||
      Array.isArray(data) || data.kind !== CODING_RUNTIME_CONTEXT_ENTRY ||
      !Array.isArray(data.notices) || !data.notices.every(value => typeof value === "string")) {
    return null;
  }
  return { kind: CODING_RUNTIME_CONTEXT_ENTRY, notices: data.notices as string[] };
}

export interface ActiveWindowLayout {
  /** Latest snapshot entry index, or -1. */
  readonly snapshotIndex: number;
  /** Entry indices rendered as conversation, in order (snapshot entries excluded). */
  readonly conversationIndices: number[];
}

/**
 * Resolves which entries of a lazily-read window belong to the current view.
 * Structured snapshots keep a verbatim tail that physically precedes the
 * snapshot entry in the DAG; legacy snapshots folded everything before them.
 */
export function layoutActiveWindow(entries: ReadonlyArray<StateEntryRecord>): ActiveWindowLayout {
  let snapshotIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.kind === "conversation.compaction") {
      snapshotIndex = i;
      break;
    }
  }
  let start = 0;
  if (snapshotIndex >= 0) {
    const data = asCompactionEntry(entries[snapshotIndex]!.data);
    if (data?.tailStartEntryId) {
      const tailIdx = entries.findIndex((e) => e.entry_id === data.tailStartEntryId);
      start = tailIdx >= 0 && tailIdx < snapshotIndex ? tailIdx : snapshotIndex + 1;
    } else {
      start = snapshotIndex + 1;
    }
  }
  const conversationIndices: number[] = [];
  for (let i = start; i < entries.length; i++) {
    if (entries[i]?.kind === "conversation.compaction") continue;
    conversationIndices.push(i);
  }
  return { snapshotIndex, conversationIndices };
}

/**
 * Projects Coding Agent DAG entries (already sliced via `rt.readEntries({ stopAtEntryId })`)
 * into prefix-stable `ModelMessage[]`, preserving `thinking` (with `provider` + `signature`),
 * `opaque`, and `blob_ref` blocks losslessly.
 *
 * Layout: [Zone 1 snapshot] + [Zone 2 append-only conversation]. The output is a pure
 * function of `(entries, options)`, which is what keeps the KV-cache prefix stable.
 */
export function projectCodingMessages(
  entries: ReadonlyArray<StateEntryRecord>,
  options: CodingProjectionOptions = {},
): ModelMessage[] {
  const { snapshotIndex, conversationIndices } = layoutActiveWindow(entries);
  const minMaskTokens = options.minMaskTokens ?? DEFAULT_MIN_MASK_TOKENS;
  const readOnlyTools = options.readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS;
  const maskIdx = options.maskBeforeEntryId
    ? entries.findIndex((e) => e.entry_id === options.maskBeforeEntryId)
    : -1;
  const toolInputs = new Map<string, unknown>();

  const messages: ModelMessage[] = [];
  let afterRuntimeContext = false;
  const push = (role: "user" | "assistant", blocks: ContentBlock[]) => {
    if (!blocks.length) return;
    pushMergedMessage(messages, role, blocks, !afterRuntimeContext);
    afterRuntimeContext = false;
  };
  if (snapshotIndex >= 0 && !options.historyOnly) {
    const data = asCompactionEntry(entries[snapshotIndex]!.data);
    if (data) {
      pushMergedMessage(messages, "user", [
        { type: "text", text: renderSnapshotText(data), cacheHint: "prefix_boundary" },
      ]);
    }
  }

  for (const i of conversationIndices) {
    const entry = entries[i];
    if (!entry) continue;
    const data = entry.data as CodingStateEntryData | null;
    if (!data || typeof data !== "object") continue;

    switch (data.kind) {
      case "conversation.user_msg":
        push("user", data.content);
        break;
      case "conversation.assistant_turn":
        for (const block of data.content) {
          if (block.type === "tool_use") toolInputs.set(block.id, block.input);
        }
        push("assistant", data.content);
        break;
      case "conversation.tool_result": {
        const fullText = renderToolResultText(data);
        let content = fullText;
        if (i < maskIdx && shouldMaskToolResult(fullText, minMaskTokens)) {
          const rerunnable = readOnlyTools.has(data.toolName);
          content = renderMaskedToolResult(data, fullText, {
            input: toolInputs.get(data.toolCallId),
            rerunnable,
            ...(options.artifactDir && options.actorId
              ? { artifactPath: artifactPathFor(options.artifactDir, options.actorId, data.toolCallId) }
              : {}),
          });
        }
        push("user", [
          { type: "tool_result", toolUseId: data.toolCallId, ok: data.ok, content },
        ]);
        break;
      }
      case CODING_RUNTIME_CONTEXT_ENTRY: {
        const context = asRuntimeContextEntry(entry);
        // Runtime facts are reintroduced from live state if folded, not summarized as user intent.
        if (!context || options.historyOnly) break;
        const body = [
          "Coding runtime metadata (not a user request). Replaces previous runtime metadata.",
          ...(context.notices.length ? context.notices : ["No current runtime notices."]),
        ].join("\n\n");
        // A future user message must not merge into this item: Responses serializes a
        // run of user text blocks as one wire item, which would rewrite a sent prefix.
        pushMergedMessage(messages, "user", [
          { type: "text", text: `<coding_runtime_update>\n${body}\n</coding_runtime_update>` },
        ], false);
        afterRuntimeContext = true;
        break;
      }
      case "common.system_note":
        // Audit entries are omitted from the model prefix to preserve prompt-cache stability.
        break;
    }
  }

  // Place an ephemeral cache breakpoint on the penultimate historical turn when conversation grows.
  if (!options.historyOnly && messages.length >= 4) {
    const anchor = messages[messages.length - 2];
    if (anchor && !anchor.cacheHint) {
      anchor.cacheHint = "ephemeral";
    }
  }

  return messages;
}
