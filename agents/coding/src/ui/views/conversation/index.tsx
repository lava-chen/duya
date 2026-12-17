import { SessionBranchContext } from "../../workbench/runtime/session-branch";
import { Button, IconButton } from "@duya/ui/primitives";
import { AttachableSelection, ConversationAttachments, isLocalAttachment } from "../../coding-attachments";
import { ThinkingBlock, ToolTimelineItem } from "@duya/ui/agent";
import React, { useContext, useRef, useState, type ReactNode } from "react";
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
import type { UiExtension, UiMarkdownService } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import styles from "./system-note.module.css";
import userStyles from "./user-message-text.module.css";
import { UserMessageText } from "./user-message-text";

export function messageAnchor(id: string) {
  return "duya-coding-message-" + id;
}

function MessageActions({ entry, text, user = false }: { entry: StateEntryRecord; text: string; user?: boolean }) {
  const actions = useContext(SessionBranchContext);
  const locale = useUiLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed">();
  const edit = user && actions?.canEdit(entry);
  const fork = !user && actions?.canForkFrom(entry);
  const pinned = !user && Boolean(actions?.pinned.includes(entry.entry_id));
  const copy = text.trim() && <IconButton icon={copyStatus === "copied" ? "check" : "copy"}
    label={copyStatus === "copied" ? (zh ? "已复制" : "Copied") : (zh ? "复制消息" : "Copy message")}
    onClick={() => void (async () => {
      try { await navigator.clipboard.writeText(text); setCopyStatus("copied"); }
      catch { setCopyStatus("failed"); }
    })()} />;
  const forkButton = fork && <IconButton icon="branch" label={zh ? "从此处创建分支" : "Fork from here"}
    onClick={() => actions?.forkFrom(entry)} />;
  const timestamp = entry.created_at_ms > 0 && Number.isFinite(entry.created_at_ms) ? new Date(entry.created_at_ms) : null;
  const validTime = timestamp && Number.isFinite(timestamp.getTime()) ? timestamp : null;
  const date = validTime?.toDateString() === new Date().toDateString()
    ? validTime.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false })
    : validTime?.toLocaleDateString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  const time = date && <time dateTime={validTime?.toISOString()} title={validTime?.toLocaleString(locale)}>{date}</time>;
  return <div className={userStyles.messageActions} data-message-actions={user ? "user" : "assistant"}
    role="group" aria-label={zh ? "消息操作" : "Message actions"}>
    {user ? <>
      {time}{copy}
      {edit && <IconButton icon="pencil" label={zh ? "编辑消息" : "Edit message"} onClick={() => actions?.startEdit(entry)} />}
    </> : <>
      {copy}{forkButton}
      {actions && <IconButton icon="pin" label={pinned ? (zh ? "取消固定消息" : "Unpin message") : (zh ? "固定消息" : "Pin message")}
        aria-pressed={pinned} onClick={() => actions.togglePin(entry)} />}
      {time}
    </>}
    {copyStatus === "failed" && <span role="status">{zh ? "复制失败" : "Could not copy"}</span>}
  </div>;
}

function UserMessageItem({ entry, markdown }: { entry: StateEntryRecord; markdown: UiMarkdownService }) {
  const actions = useContext(SessionBranchContext);
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  const caretPlaced = useRef(false);
  const data = entry.data as unknown as ConversationUserMsgEntry;
  if (!data || !Array.isArray(data.content)) return null;
  const attachments = data.content.filter(isLocalAttachment);
  const text = data.content.filter(block => !isLocalAttachment(block))
    .map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
    .join("\n\n");
  const isEditing = actions?.editingEntryId === entry.entry_id;
  if (!isEditing) caretPlaced.current = false;
  const canSubmit = Boolean(actions && !actions.editBusy && actions.editText.trim());
  return (
    <div
      id={messageAnchor(entry.entry_id)}
      tabIndex={-1}
      data-duya-entry="conversation.user_msg"
      className={userStyles.userMessage}
    >
      {isEditing && actions ? (
        <form className="duya-inline-editor" onSubmit={event => { event.preventDefault(); void actions.submitEdit(); }}>
          <textarea
            aria-label={zh ? "编辑消息" : "Edit message"}
            value={actions.editText}
            disabled={actions.editBusy}
            autoFocus
            rows={Math.min(10, Math.max(2, actions.editText.split("\n").length))}
            onFocus={event => {
              if (caretPlaced.current) return;
              caretPlaced.current = true;
              const length = event.currentTarget.value.length;
              event.currentTarget.setSelectionRange(length, length);
            }}
            onChange={event => actions.setEditText(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape") {
                event.preventDefault();
                actions.cancelEdit();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                if (canSubmit) void actions.submitEdit();
              }
            }}
          />
          {actions.editError && <div role="alert" className="duya-inline-editor-error">{actions.editError}</div>}
          <div className="duya-inline-editor-actions">
            <Button type="button" tone="neutral" shape="pill" disabled={actions.editBusy} onClick={() => actions.cancelEdit()}>
              {zh ? "取消" : "Cancel"}
            </Button>
            <Button type="submit" tone="primary" shape="pill" disabled={!canSubmit}>
              {actions.editBusy ? (zh ? "发送中…" : "Sending…") : (zh ? "发送" : "Send")}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <ConversationAttachments actorId={entry.actor_id} attachments={attachments} hasText={Boolean(text || data.isSteer)} />
          {(text || data.isSteer) && <div className={userStyles.bubble} data-duya-user-bubble>
            {data.isSteer ? (
              <span className="mr-2 rounded bg-[var(--warning-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--warning)]">
                steer
              </span>
            ) : null}
            {text && <AttachableSelection actorId={entry.actor_id} name="User selection.txt"
              origin={{ kind: "user_message_selection", entryId: entry.entry_id }}>
              <UserMessageText markdown={markdown} source={text} />
            </AttachableSelection>}
          </div>}
          <MessageActions entry={entry} text={data.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n\n")} user />
        </>
      )}
    </div>
  );
}

export function PinnedConversationMessages({ entries }: { entries: readonly StateEntryRecord[] }) {
  const actions = useContext(SessionBranchContext);
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  if (!actions?.pinned.length) return null;
  const byId = new Map(entries.map(entry => [entry.entry_id, entry]));
  return <details className={userStyles.pinnedMessages}>
    <summary>{zh ? "已固定消息" : "Pinned messages"} · {actions.pinned.length}</summary>
    <ul>{actions.pinned.map(id => {
      const entry = byId.get(id);
      if (!entry) return <li key={id}>{zh ? "请加载更早的消息以定位" : "Load earlier messages to jump to this pin."}</li>;
      const text = (entry.data as unknown as ConversationAssistantTurnEntry).content
        ?.flatMap(block => block.type === "text" ? [block.text] : []).join(" ").trim() ?? "";
      return <li key={id}><button type="button" onClick={() => {
        const target = document.getElementById(messageAnchor(id));
        target?.scrollIntoView({ block: "center" });
        target?.focus({ preventScroll: true });
      }}>{text.slice(0, 110)}{text.length > 110 ? "…" : ""}</button></li>;
    })}</ul>
  </details>;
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

function CodingModelTimeoutNote() {
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  return <>{zh ? "等待模型回复超时。已完成的工具结果已保留；不完整的模型输出不会执行。可发送下一条消息继续。"
    : "Timed out waiting for the model. Completed tool results were kept and incomplete model output was not executed. Send another message to continue."}</>;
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
        renderEntry: (entry, ctx) => <UserMessageItem key={entry.entry_id} entry={entry} markdown={ctx.markdown} />,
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
                  {ctx.markdown.render({ source: content.text, streaming: false, allowArtifacts: true })}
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
              id={messageAnchor(entry.entry_id)} tabIndex={-1}
              data-duya-entry="conversation.assistant_turn"
              className="space-y-2"
            >
              {parts}
              {data.stopReason === "end_turn" && data.content.some(block => block.type === "text" && block.text.trim()) &&
                <MessageActions entry={entry} text={data.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n\n")} />}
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
          const detail = data.detail as { message?: unknown; type?: unknown; code?: unknown; stage?: unknown } | null | undefined;
          if (ctx.protocol === CODING_PROTOCOL_ID) {
            if (data.reason === "config_changed" && detail?.type === "capabilities_changed") {
              return <CodingLifecycleNote note="permissions" />;
            }
            if (data.reason === "cancelled") return <CodingLifecycleNote note="cancelled" />;
          }
          const modelTimedOut = ctx.protocol === CODING_PROTOCOL_ID && data.reason === "error"
            && detail?.stage === "model" && detail.code === "DRIVER_TIMEOUT";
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
              <span className="text-[var(--muted)]">{kernelUpdateRequired ? <KernelUpdateRequired /> : modelTimedOut ? <CodingModelTimeoutNote /> : compactValue(data.detail)}</span>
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
