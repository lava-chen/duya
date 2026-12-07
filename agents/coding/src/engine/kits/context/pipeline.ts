import type {
  ContentBlock,
  ModelCompleteRequest,
  ModelMessage,
  ModelToolDef,
} from "@duya/ai/schema";
import type { StateEntryRecord, VisibleMount } from "@duya-ai/protocol";
import type { HarnessExtension } from "../../extensions/types.js";
import type { CommonControlState } from "../../../protocol.js";
import type { ConversationStateEntryData } from "../../../wire/conversation.js";
import { findCompactionAnchorIndex } from "./compaction.js";

function pushMergedMessage(
  messages: ModelMessage[],
  role: "user" | "assistant",
  blocks: ContentBlock[],
): void {
  if (blocks.length === 0) return;
  const last = messages[messages.length - 1];
  if (last && last.role === role) {
    last.content.push(...blocks);
  } else {
    messages.push({ role, content: [...blocks] });
  }
}

/**
 * Projects persisted DAG `state_entries` into a prefix-stable `ModelMessage[]`
 * list, starting from `baseEntryId` / latest compaction anchor and coalescing
 * adjacent user/tool_result entries to satisfy Anthropic/OpenAI turn alternation.
 */
export function projectConversationMessages(
  entries: ReadonlyArray<StateEntryRecord>,
  baseEntryId?: string | null,
): ModelMessage[] {
  const startIdx = findCompactionAnchorIndex(entries, baseEntryId);

  const messages: ModelMessage[] = [];
  for (let i = startIdx; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const data = entry.data as ConversationStateEntryData | null;
    if (!data || typeof data !== "object") continue;

    switch (data.kind) {
      case "conversation.compaction":
        pushMergedMessage(messages, "user", [
          { type: "text", text: `[Context Compaction Summary]\n${data.summary}` },
        ]);
        break;
      case "conversation.user_msg":
        pushMergedMessage(messages, "user", data.content);
        break;
      case "conversation.assistant_turn":
        pushMergedMessage(messages, "assistant", data.content);
        break;
      case "conversation.tool_result": {
        const rawText =
          typeof data.output === "string"
            ? data.output
            : JSON.stringify(data.ok ? data.output : { error: data.error ?? data.output });
        const content = data.ok ? rawText : (data.error ?? rawText);
        const withOffload =
          data.offloadedPath && !content.includes(data.offloadedPath)
            ? `${content}\n[offloaded output: ${data.offloadedPath}]`
            : content;
        pushMergedMessage(messages, "user", [
          {
            type: "tool_result",
            toolUseId: data.toolCallId,
            ok: data.ok,
            content: withOffload,
          },
        ]);
        break;
      }
      case "common.system_note":
        // System notes are informative audit entries; omitted from LLM prefix to keep prompt caching stable.
        break;
    }
  }

  return messages;
}

export interface AssembleContextParams<
  TControl extends CommonControlState = CommonControlState,
> {
  baseSystemPrompt: string;
  state: TControl;
  entries: ReadonlyArray<StateEntryRecord>;
  baseEntryId?: string | null;
  mounts: ReadonlyArray<VisibleMount>;
  extensions?: ReadonlyArray<HarnessExtension<TControl>>;
  tools?: ModelToolDef[];
}

/**
 * Three-stage KV-Cache friendly context pipeline:
 * 1. Pinned Prefix (`baseSystemPrompt` + extension `pinnedPrefix` slots -> `system`)
 * 2. History (prefix-stable projected DAG entries from compaction anchor)
 * 3. Dynamic Tail (extension `dynamicTail` slots appended only at the end)
 */
export async function assembleContext<
  TControl extends CommonControlState = CommonControlState,
>(params: AssembleContextParams<TControl>): Promise<ModelCompleteRequest> {
  const pinnedPrefix: string[] = [];
  const dynamicTail: string[] = [];

  for (const ext of params.extensions ?? []) {
    if (!ext.contextSlots) continue;
    const patch = await ext.contextSlots({
      state: params.state,
      entries: params.entries,
      mounts: params.mounts,
    });
    if (patch.pinnedPrefix && patch.pinnedPrefix.length > 0) {
      pinnedPrefix.push(...patch.pinnedPrefix.filter((s) => s.length > 0));
    }
    if (patch.dynamicTail && patch.dynamicTail.length > 0) {
      dynamicTail.push(...patch.dynamicTail.filter((s) => s.length > 0));
    }
  }

  const systemParts = [params.baseSystemPrompt, ...pinnedPrefix].filter(
    (s) => s.trim().length > 0,
  );
  const messages = projectConversationMessages(params.entries, params.baseEntryId);

  if (dynamicTail.length > 0) {
    pushMergedMessage(messages, "user", [
      { type: "text", text: dynamicTail.join("\n\n") },
    ]);
  }

  return {
    system: systemParts.join("\n\n"),
    messages,
    ...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
  };
}
