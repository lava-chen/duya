import React, { createContext, useRef, useState, type ReactNode } from "react";
import { Dialog } from "@duya/ui/primitives";
import type { StateEntryRecord } from "@duya-ai/protocol";
import type { OpenSessionHandle, SessionHubPort } from "@duya/plugin/session";
import { CODING_PROTOCOL_ID, type ConversationAssistantTurnEntry, type ConversationUserMsgEntry } from "../../../protocol.js";
import { encodeCodingInput } from "../../../presentation";
import { isSessionRunning, type SessionProjection } from "../../../presentation/projection";
import styles from "./session-branch.module.css";

export function canBranch(projection: SessionProjection) {
  return projection.protocol === CODING_PROTOCOL_ID && !projection.actor?.parent_actor_id &&
    (projection.status === "PARKED" || projection.status === "CREATED" ||
      (projection.status === "ACTIVE" && projection.durableTurnSeen && projection.turnStatus !== "idle")) &&
    !projection.running && !isSessionRunning(projection) && !projection.pendingTraps.length &&
    !projection.pendingInteraction && !projection.backgroundInteraction;
}

export function editableMessage(entry: StateEntryRecord, actorId: string, cpSeq: number) {
  if (entry.actor_id !== actorId || entry.kind !== "conversation.user_msg") return;
  const data = entry.data as unknown as ConversationUserMsgEntry | null;
  const checkpoint = data?.editForkCheckpoint;
  if (!data || typeof checkpoint !== "number" || !Number.isSafeInteger(checkpoint) ||
      checkpoint < 0 || checkpoint >= cpSeq || data.isSteer || data.delegationTaskId ||
      data.mentions?.length || data.content?.length !== 1) return;
  const content = data.content[0];
  if (content?.type !== "text" || typeof content.text !== "string" || !content.text.trim()) return;
  return { checkpoint, text: content.text };
}

function messageCheckpoint(entry: StateEntryRecord, projection: SessionProjection): number | undefined {
  if (entry.actor_id !== projection.actorId) return;
  if (entry.kind === "conversation.user_msg") {
    const user = entry.data as unknown as ConversationUserMsgEntry;
    if (!user?.turnId || user.isSteer || user.delegationTaskId) return;
    const answer = projection.entries.find(candidate => candidate.entry_seq > entry.entry_seq &&
      candidate.actor_id === entry.actor_id && candidate.kind === "conversation.assistant_turn" &&
      (candidate.data as unknown as ConversationAssistantTurnEntry | null)?.turnId === user.turnId &&
      (candidate.data as unknown as ConversationAssistantTurnEntry | null)?.forkCheckpoint !== undefined);
    return answer && messageCheckpoint(answer, projection);
  }
  if (entry.kind !== "conversation.assistant_turn") return;
  const reply = entry.data as unknown as ConversationAssistantTurnEntry | null;
  const checkpoint = reply?.forkCheckpoint;
  if (reply?.stopReason === "end_turn" && typeof checkpoint === "number" && Number.isSafeInteger(checkpoint) &&
      checkpoint > 0 && checkpoint <= projection.cpSeq) return checkpoint;
}

type Target = { entryId: string; checkpoint: number; type: "edit" | "rewind" | "fork" };
type BranchRequest = { actorId: string; checkpoint: number; target?: Target; original?: string };
type BranchActions = {
  fork(): void;
  canFork: boolean;
  canEdit(entry: StateEntryRecord): boolean;
  canForkFrom(entry: StateEntryRecord): boolean;
  edit(entry: StateEntryRecord): void;
  rewind(entry: StateEntryRecord): void;
  forkFrom(entry: StateEntryRecord): void;
  pinned: readonly string[];
  togglePin(entry: StateEntryRecord): void;
};
function localPins(actorId: string | undefined): string[] {
  if (!actorId) return [];
  try {
    const data: unknown = JSON.parse(localStorage.getItem("duya.coding.message-pins:" + actorId) ?? "[]");
    return Array.isArray(data) ? data.filter((id): id is string => typeof id === "string").slice(-24) : [];
  } catch { return []; }
}
export const SessionBranchContext = createContext<BranchActions | undefined>(undefined);

export function SessionBranchProvider({ children, hub, activeHandle, projection, zh, enabled = true }: {
  children: ReactNode;
  hub?: SessionHubPort<SessionProjection>;
  activeHandle: OpenSessionHandle<SessionProjection> | null;
  projection: SessionProjection | null;
  zh: boolean;
  enabled?: boolean;
}) {
  const [request, setRequest] = useState<BranchRequest>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const canOpen = Boolean(enabled && hub && activeHandle && projection && activeHandle.actorId === projection.actorId && typeof activeHandle.fork === "function" &&
    canBranch(projection) && projection.entries.length > 0);
  const actorId = enabled ? projection?.actorId : undefined;
  const [pinsState, setPinsState] = useState<{ actorId: string; ids: string[] }>();
  const pinned = pinsState?.actorId === actorId && pinsState ? pinsState.ids : localPins(actorId);
  const togglePin = (entry: StateEntryRecord) => {
    if (!actorId || entry.kind !== "conversation.assistant_turn") return;
    const ids = pinned.includes(entry.entry_id)
      ? pinned.filter(id => id !== entry.entry_id) : [...pinned, entry.entry_id].slice(-24);
    try { localStorage.setItem("duya.coding.message-pins:" + actorId, JSON.stringify(ids)); } catch { /* keep in memory */ }
    setPinsState({ actorId, ids });
  };
  const open = (target?: Target, original?: string) => {
    if (!canOpen || !projection) return;
    setRequest({ actorId: projection.actorId, checkpoint: target?.checkpoint ?? projection.cpSeq, target, original });
    setText(original ?? "");
    setError("");
  };
  async function submit() {
    if (inFlight.current || !request || !hub || !activeHandle || activeHandle.actorId !== request.actorId) return;
    const current = activeHandle.store.getSnapshot();
    const target = request.target;
    const entry = target && current.entries.find(e => e.entry_id === target.entryId);
    const checkpoint = target && entry && (target.type === "fork"
      ? messageCheckpoint(entry, current) : editableMessage(entry, current.actorId, current.cpSeq)?.checkpoint);
    if (!canBranch(current) || (target && checkpoint !== target.checkpoint)) {
      setError(zh ? "会话状态已变化，请关闭后重试。" : "The conversation changed. Close this dialog and try again.");
      return;
    }
    if (target?.type === "edit" && (!text.trim() || request.original === text)) return;
    setError("");
    setBusy(true);
    inFlight.current = true;
    let forkId: string | undefined;
    try {
      const fork = await activeHandle.fork({ atCpSeq: request.checkpoint });
      forkId = fork.actor_id;
      if (hub.getActive()?.actorId !== request.actorId) throw new Error("Session focus changed");
      const branch = await hub.openOrFocus(fork.actor_id);
      if (target?.type === "edit") await branch.send(encodeCodingInput(text), `coding-edit-fork:${target.entryId}`);
      setRequest(undefined);
    } catch {
      if (forkId) {
        setRequest(undefined);
        setError(zh ? "分支已创建，但未能打开或发送。请在新会话里确认消息状态后继续。" :
          "The branch was created, but could not be opened or sent. Check the new conversation before sending again.");
      } else setError(zh ? "无法确认创建分支。请先检查会话列表，再尝试。" :
        "Could not confirm the branch was created. Check the conversation list before trying again.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const actions: BranchActions | undefined = enabled && projection ? {
    fork: () => open(), canFork: canOpen,
    canEdit: entry => canOpen && Boolean(editableMessage(entry, projection.actorId, projection.cpSeq)),
    canForkFrom: entry => canOpen && messageCheckpoint(entry, projection) !== undefined,
    edit: entry => {
      const message = editableMessage(entry, projection.actorId, projection.cpSeq);
      if (message) open({ type: "edit", entryId: entry.entry_id, checkpoint: message.checkpoint }, message.text);
    },
    rewind: entry => {
      const message = editableMessage(entry, projection.actorId, projection.cpSeq);
      if (message) open({ type: "rewind", entryId: entry.entry_id, checkpoint: message.checkpoint });
    },
    forkFrom: entry => {
      const checkpoint = messageCheckpoint(entry, projection);
      if (checkpoint !== undefined) open({ type: "fork", entryId: entry.entry_id, checkpoint });
    },
    pinned, togglePin,
  } : undefined;
  const editing = request?.target?.type === "edit";
  const rewinding = request?.target?.type === "rewind";
  return <SessionBranchContext.Provider value={actions}>
    {children}
    {request && (busy || request.actorId === projection?.actorId) && (
      <Dialog title={editing ? (zh ? "编辑消息并创建分支" : "Edit message in a new branch")
        : rewinding ? (zh ? "从此消息前重开" : "Rewind before this message") : (zh ? "创建会话分支" : "Fork conversation")} onClose={() => { if (!busy) setRequest(undefined); }}
        className={styles.dialog}>
        <form onSubmit={event => { event.preventDefault(); void submit(); }}>
          <p>{editing
            ? (zh ? "从这条消息之前另开会话并发送改写。原会话不会改变。" : "Start before this message and send the revision. The original conversation is unchanged.")
            : (zh ? "从选定位置另开会话，原会话不变。" : "Start a new conversation from the selected point. The original stays unchanged.")}</p>
          <p>{zh ? "分支继续使用当前工作区，不会还原文件或外部操作。" : "The workspace is shared. Files and external actions are not rolled back."}</p>
          {editing && <textarea aria-label={zh ? "修改后的消息" : "Revised message"} value={text} data-duya-dialog-focus
            disabled={busy} rows={5} onChange={event => setText(event.target.value)} />}
          {error && <div role="alert">{error}</div>}
          <div className={styles.actions}>
            <button type="button" disabled={busy} onClick={() => setRequest(undefined)}>{zh ? "取消" : "Cancel"}</button>
            <button type="submit" disabled={busy || !canOpen || Boolean(editing && (!text.trim() || text === request.original))}
              data-duya-dialog-focus={!editing || undefined}>
              {busy ? (zh ? "正在创建…" : "Creating…")
                : editing ? (zh ? "创建分支并发送" : "Fork and send") : (zh ? "创建分支" : "Create branch")}
            </button>
          </div>
        </form>
      </Dialog>
    )}
    {!request && error && <div className={styles.notice} role="alert">{error}{" "}
      <button type="button" onClick={() => setError("")}>{zh ? "关闭" : "Dismiss"}</button>
    </div>}
  </SessionBranchContext.Provider>;
}
