import React, { createContext, useRef, useState, type ReactNode } from "react";
import { Dialog } from "@duya/ui/primitives";
import type { StateEntryRecord } from "@duya-ai/protocol";
import type { OpenSessionHandle, SessionHubPort } from "@duya/plugin/session";
import { CODING_PROTOCOL_ID, type ConversationUserMsgEntry } from "../../../protocol.js";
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

type BranchRequest = { actorId: string; checkpoint: number; message?: { entryId: string; checkpoint: number; text: string } };
type BranchActions = {
  fork(): void;
  canEdit(entry: StateEntryRecord): boolean;
  edit(entry: StateEntryRecord): void;
};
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
  const open = (message?: BranchRequest["message"]) => {
    if (!canOpen || !projection) return;
    setRequest({ actorId: projection.actorId, checkpoint: message?.checkpoint ?? projection.cpSeq, message });
    setText(message?.text ?? "");
    setError("");
  };
  async function submit() {
    if (inFlight.current || !request || !hub || !activeHandle || activeHandle.actorId !== request.actorId) return;
    const current = activeHandle.store.getSnapshot();
    const target = request.message && current.entries.find(e => e.entry_id === request.message!.entryId);
    if (!canBranch(current) || (request.message && (!target ||
        editableMessage(target, current.actorId, current.cpSeq)?.checkpoint !== request.message.checkpoint))) {
      setError(zh ? "会话状态已变化，请关闭后重试。" : "The conversation changed. Close this dialog and try again.");
      return;
    }
    if (request.message && (!text.trim() || request.message.text === text)) return;
    setError("");
    setBusy(true);
    inFlight.current = true;
    let forkId: string | undefined;
    try {
      const fork = await activeHandle.fork({ atCpSeq: request.checkpoint });
      forkId = fork.actor_id;
      if (hub.getActive()?.actorId !== request.actorId) throw new Error("Session focus changed");
      const branch = await hub.openOrFocus(fork.actor_id);
      if (request.message) await branch.send(encodeCodingInput(text), `coding-edit-fork:${request.message.entryId}`);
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
  const actions: BranchActions | undefined = canOpen && projection ? {
    fork: () => open(),
    canEdit: entry => Boolean(editableMessage(entry, projection.actorId, projection.cpSeq)),
    edit: entry => {
      const message = editableMessage(entry, projection.actorId, projection.cpSeq);
      if (message) open({ ...message, entryId: entry.entry_id });
    },
  } : undefined;
  return <SessionBranchContext.Provider value={actions}>
    {children}
    {request && (busy || request.actorId === projection?.actorId) && (
      <Dialog title={request.message ? (zh ? "编辑消息并创建分支" : "Edit message in a new branch")
        : (zh ? "创建会话分支" : "Fork conversation")} onClose={() => { if (!busy) setRequest(undefined); }}
        className={styles.dialog}>
        <form onSubmit={event => { event.preventDefault(); void submit(); }}>
          <p>{request.message
            ? (zh ? "从这条消息之前另开会话并发送改写。原会话不会改变。" : "Start before this message and send the revision. The original conversation is unchanged.")
            : (zh ? "从此会话当前的已完成历史另开会话。" : "Start a new conversation from the current completed history.")}</p>
          <p>{zh ? "分支继续使用当前工作区，不会还原文件或外部操作。" : "The workspace is shared. Files and external actions are not rolled back."}</p>
          {request.message && <textarea aria-label={zh ? "修改后的消息" : "Revised message"} value={text} data-duya-dialog-focus
            disabled={busy} rows={5} onChange={event => setText(event.target.value)} />}
          {error && <div role="alert">{error}</div>}
          <div className={styles.actions}>
            <button type="button" disabled={busy} onClick={() => setRequest(undefined)}>{zh ? "取消" : "Cancel"}</button>
            <button type="submit" disabled={busy || !canOpen || Boolean(request.message && (!text.trim() || text === request.message.text))}
              data-duya-dialog-focus={!request.message || undefined}>
              {busy ? (zh ? "正在创建…" : "Creating…")
                : request.message ? (zh ? "创建分支并发送" : "Fork and send") : (zh ? "创建分支" : "Create branch")}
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
