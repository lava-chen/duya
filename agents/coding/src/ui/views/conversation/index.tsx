import { SessionBranchContext } from "../../workbench/runtime/session-branch";
import { IconButton } from "@duya/ui/primitives";
import { AttachableSelection, ConversationAttachments, isLocalAttachment } from "../../coding-attachments";
import { ThinkingBlock, ToolTimelineItem } from "@duya/ui/agent";
import React, { useContext, type ReactNode } from "react";
import {
  AGENT_COMMANDS_ENTRY,
  AGENT_COMMAND_RESULT_ENTRY,
  CODING_PROTOCOL_ID,
  type CommonSystemNoteEntry,
} from "../../../protocol.js";
import {
  CONVERSATION_TRAIT_ID,
  type ConversationAssistantTurnEntry,
  type ConversationCompactionEntry,
  type ConversationToolResultEntry,
  type ConversationUserMsgEntry,
} from "../../../protocol.js";
import type { StateEntryRecord } from "@duya-ai/protocol";
import type { UiExtension } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import styles from "./system-note.module.css";
import userStyles from "./user-message-text.module.css";
import { UserMessageText } from "./user-message-text";

function EditMessageAction({ entry }: { entry: StateEntryRecord }) {
  const actions = useContext(SessionBranchContext);
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  if (!actions?.canEdit(entry)) return null;
  return <IconButton icon="branch" label={zh ? "编辑并创建分支" : "Edit in a new branch"}
    onClick={() => actions.edit(entry)} />;
}

function compactValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function KernelUpdateRequired() {
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  return <>{zh
    ? "当前连接的 Duya Kernel 版本过旧。更新并重启 Kernel 后，再重新发送消息。"
    : "The connected Duya Kernel is out of date. Update and restart it, then resend your message."}</>;
}

function CodingLifecycleNote({ note }: { note: "permissions" | "cancelled" }) {
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  const text = note === "permissions"
    ? (zh ? "会话权限已更新" : "Session permissions updated")
    : (zh ? "本轮已停止" : "Turn stopped");
  return <div className={styles.lifecycle} data-duya-entry="common.system_note" data-duya-note={note}>{text}</div>;
}

/**
 * Built-in UI extension implementing generic `duya.conversation/v1` rendering
 * across user messages, streaming turns, tool calls/results, compaction, and system notes.
 */
export function createConversationUiExtension(): UiExtension {
  return {
    name: "builtin.ui.conversation",
    order: 10,
    register(api) {
      api.registerRenderer({
        id: "builtin.ui.conversation.commands_hide",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: AGENT_COMMANDS_ENTRY,
        renderEntry: () => <></>,
      });

      api.registerRenderer({
        id: "builtin.ui.conversation.command_result",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: AGENT_COMMAND_RESULT_ENTRY,
        renderEntry: (entry) => {
          const data = entry.data as { text?: unknown; ok?: unknown } | null;
          if (!data || typeof data.text !== "string") return null;
          return (
            <div
              key={entry.entry_id}
              data-duya-entry="agent.command_result"
              className={`rounded-lg border px-3 py-2 text-xs ${
                data.ok === true
                  ? "border-[var(--border)] bg-[var(--surface)] text-[var(--muted)]"
                  : "border-[var(--warning)] bg-[var(--warning-soft)] text-[var(--text)]"
              }`}
            >
              {data.text}
            </div>
          );
        },
      });

      api.registerRenderer({
        id: "builtin.ui.conversation.user_msg",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "conversation.user_msg",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as ConversationUserMsgEntry;
          if (!data || !Array.isArray(data.content)) return null;
          const attachments = data.content.filter(isLocalAttachment);
          const text = data.content.filter(block => !isLocalAttachment(block))
            .map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
            .join("\n\n");
          return (
            <div
              key={entry.entry_id}
              data-duya-entry="conversation.user_msg"
              className="flex justify-end"
            >
              <EditMessageAction entry={entry} />
              <div className={`min-w-0 max-w-[85%] rounded-2xl border px-3.5 py-2 text-sm text-[var(--text)] ${userStyles.bubble}`}>
                {data.isSteer ? (
                  <span className="mr-2 rounded bg-[var(--warning-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--warning)]">
                    steer
                  </span>
                ) : null}
                <ConversationAttachments actorId={entry.actor_id} attachments={attachments} hasText={Boolean(text)} />
                {text && <UserMessageText markdown={ctx.markdown} source={text} />}
              </div>
            </div>
          );
        },
      });

      api.registerRenderer({
        id: "builtin.ui.conversation.assistant_turn",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "conversation.assistant_turn",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as ConversationAssistantTurnEntry;
          if (!data || !Array.isArray(data.content)) return null;
          const parts: ReactNode[] = [];
          data.content.forEach((content, index) => {
            if (content.type === "thinking" && content.text) {
              parts.push(
                <ThinkingBlock key={`${entry.entry_id}:think:${index}`} label="Thinking" text={content.text} />,
              );
            } else if (content.type === "text" && content.text) {
              parts.push(
                <AttachableSelection key={`${entry.entry_id}:text:${index}`} actorId={entry.actor_id}
                  name="Agent selection.txt" origin={{ kind: "agent_reply_selection", entryId: entry.entry_id }}>
                  {ctx.markdown.render({ source: content.text, streaming: false })}
                </AttachableSelection>,
              );
            } else if (content.type === "tool_use") {
              parts.push(
                <div key={`${entry.entry_id}:tu:${index}`}>
                  {ctx.renderToolCall(content.name, content.input, content.id)}
                </div>,
              );
            }
          });
          return (
            <div
              key={entry.entry_id}
              data-duya-entry="conversation.assistant_turn"
              className="space-y-2"
            >
              {parts}
            </div>
          );
        },
      });

      api.registerRenderer({
        id: "builtin.ui.conversation.tool_result",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "conversation.tool_result",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as ConversationToolResultEntry;
          if (!data || typeof data.toolName !== "string") return null;
          return (
            <div key={entry.entry_id} data-duya-entry="conversation.tool_result">
              {ctx.renderToolResult(data)}
            </div>
          );
        },
      });

      api.registerRenderer({
        id: "builtin.ui.conversation.compaction",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "conversation.compaction",
        renderEntry: (entry) => {
          const data = entry.data as unknown as ConversationCompactionEntry;
          if (!data || typeof data.summary !== "string") return null;
          return (
            <div
              key={entry.entry_id}
              data-duya-entry="conversation.compaction"
              className="border-y border-[var(--border-weak)] py-1.5 text-center text-xs text-[var(--muted)]"
            >
              {data.summary}
            </div>
          );
        },
      });

      api.registerRenderer({
        id: "builtin.ui.conversation.system_note",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "common.system_note",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as CommonSystemNoteEntry;
          if (!data || typeof data.reason !== "string") return null;
          const detail = data.detail as { message?: unknown; type?: unknown } | null | undefined;
          if (ctx.protocol === CODING_PROTOCOL_ID) {
            if (data.reason === "config_changed" && detail?.type === "capabilities_changed") {
              return <CodingLifecycleNote note="permissions" />;
            }
            if (data.reason === "cancelled") return <CodingLifecycleNote note="cancelled" />;
          }
          const kernelUpdateRequired = ctx.protocol === CODING_PROTOCOL_ID && data.reason === "error"
            && detail?.message === "unknown harness syscall: actors.capabilities_self";
          return (
            <div
              key={entry.entry_id}
              data-duya-entry="common.system_note"
              className="rounded-lg border border-[var(--warning)] bg-[var(--warning-soft)] px-3 py-2 text-xs text-[var(--text)]"
            >
              <span className="font-mono font-medium text-[var(--warning)]">
                [{data.reason}]
              </span>{" "}
              <span className="text-[var(--muted)]">{kernelUpdateRequired ? <KernelUpdateRequired /> : compactValue(data.detail)}</span>
            </div>
          );
        },
      });

      api.registerRenderer({
        id: "builtin.ui.conversation.ephemeral_model",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        renderEphemeral: (eph, ctx) => {
          if (eph.kind !== "model") return null;
          const toolCalls = Object.values(eph.toolCalls);
          return (
            <div
              key={eph.callId}
              data-duya-ephemeral="model"
              className="space-y-2"
            >
              {eph.thinking ? (
                <ThinkingBlock label="Thinking" text={eph.thinking} streaming />
              ) : null}
              {toolCalls.map((tc) => (
                <ToolTimelineItem key={`${eph.callId}:${tc.id}`} label={tc.name || "tool"} summary={tc.argsText} status="pending" />
              ))}
              {eph.text
                ? ctx.markdown.render({ source: eph.text, streaming: true })
                : null}
            </div>
          );
        },
      });
    },
  };
}
