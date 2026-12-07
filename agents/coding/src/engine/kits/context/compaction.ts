import crypto from "node:crypto";
import type { StateEntryRecord } from "@duya-ai/protocol";
import type { CommitPatch } from "../../extensions/types.js";
import type { CommonControlState } from "../../../protocol.js";
import type { ConversationCompactionEntry } from "../../../wire/conversation.js";

/**
 * Resolves the starting entry index for projection: honors `baseEntryId` when
 * present in `entries`, falling back to the latest `conversation.compaction` entry.
 */
export function findCompactionAnchorIndex(
  entries: ReadonlyArray<StateEntryRecord>,
  baseEntryId?: string | null,
): number {
  if (baseEntryId) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]?.entry_id === baseEntryId) {
        return i;
      }
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.kind === "conversation.compaction") {
      return i;
    }
  }
  return 0;
}

export interface CompactionPatchParams {
  summary: string;
  compactedUpToEntryId: string;
  entryId?: string;
}

/**
 * Builds an atomic commit patch that appends a `conversation.compaction` entry
 * and advances Kernel `base_entry_id` to the compaction anchor.
 */
export function buildCompactionCommitPatch<
  TControl extends CommonControlState = CommonControlState,
>(params: CompactionPatchParams): CommitPatch<TControl> {
  const entryId = params.entryId ?? `e_${crypto.randomUUID()}`;
  const data: ConversationCompactionEntry = {
    kind: "conversation.compaction",
    summary: params.summary,
    compactedUpToEntryId: params.compactedUpToEntryId,
  };
  return {
    baseEntryId: entryId,
    appendEntries: [
      {
        entryId,
        kind: "conversation.compaction",
        data,
      },
    ],
  };
}
