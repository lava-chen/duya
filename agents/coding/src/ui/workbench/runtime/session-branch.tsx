import React, { createContext, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Dialog } from "@duya/ui/primitives";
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

function messageCheckpoint(entry: StateEntryRecord, actorId: string, cpSeq: number): number | undefined {
  if (entry.actor_id !== actorId || entry.kind !== "conversation.assistant_turn") return;
  const reply = entry.data as unknown as ConversationAssistantTurnEntry | null;
  const checkpoint = reply?.forkCheckpoint;
  if (reply?.stopReason === "end_turn" && typeof checkpoint === "number" && Number.isSafeInteger(checkpoint) &&
      checkpoint > 0 && checkpoint <= cpSeq) return checkpoint;
}

function nextOpKey(prefix: string): string {
  const suffix = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${suffix}`;
}

export type RestoredComposerDraft = { seq: number; actorId: string; text: string };
type ForkRequest = { actorId: string; checkpoint: number; entryId?: string };
type InlineEditState = {
  actorId: string;
  entryId: string;
  checkpoint: number;
  text: string;
  key: string;
};

type BranchActions = {
  fork(): void;
  canFork: boolean;
  editLast(): void;
  canEditLast: boolean;
  blockedReason?: string;
  canEdit(entry: StateEntryRecord): boolean;
  canForkFrom(entry: StateEntryRecord): boolean;
  startEdit(entry: StateEntryRecord): void;
  editingEntryId?: string;
  editText: string;
  editBusy: boolean;
  editError: string;
  setEditText(text: string): void;
  cancelEdit(): void;
  submitEdit(): Promise<void>;
  forkFrom(entry: StateEntryRecord): void;
  restoredDraft?: RestoredComposerDraft;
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
  const [forkRequest, setForkRequest] = useState<ForkRequest>();
  const [editing, setEditing] = useState<InlineEditState>();
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState("");
  const [editError, setEditError] = useState("");
  const [noticeError, setNoticeError] = useState("");
  const [restoredDraft, setRestoredDraft] = useState<RestoredComposerDraft>();
  const draftSeq = useRef(0);
  const inFlight = useRef(false);

  const projActorId = projection?.actorId;
  const projCpSeq = projection?.cpSeq;
  const projEntries = projection?.entries;
  const sessionReady = Boolean(enabled && activeHandle && projection && activeHandle.actorId === projection.actorId &&
    canBranch(projection) && projection.entries.length > 0);
  const canFork = Boolean(sessionReady && hub && typeof activeHandle?.fork === "function");
  const canRewindSession = Boolean(sessionReady && typeof activeHandle?.rewind === "function");
  const lastUser = useMemo(
    () => projActorId && projEntries
      ? projEntries.findLast(entry => entry.kind === "conversation.user_msg" && entry.actor_id === projActorId)
      : undefined,
    [projEntries, projActorId],
  );
  const lastEditable = useMemo(
    () => projActorId !== undefined && projCpSeq !== undefined && lastUser
      ? editableMessage(lastUser, projActorId, projCpSeq)
      : undefined,
    [projActorId, projCpSeq, lastUser],
  );
  const waiting = projection && (projection.running || isSessionRunning(projection) || projection.pendingTraps.length ||
    projection.pendingInteraction || projection.backgroundInteraction);
  const blockedReason = !sessionReady
    ? (waiting ? (zh ? "等当前任务结束后可操作" : "Available when the current turn finishes")
      : (zh ? "此会话暂不可回退或创建分支" : "Editing and branching are unavailable for this conversation"))
    : undefined;

  const actorId = enabled ? projActorId : undefined;
  const [pinsState, setPinsState] = useState<{ actorId: string; ids: string[] }>();
  // Read persisted pins only when the active conversation changes, not on every streaming delta.
  const storedPins = useMemo(() => localPins(actorId), [actorId]);
  const pinned = pinsState?.actorId === actorId && pinsState ? pinsState.ids : storedPins;
  const savePins = (targetActorId: string, ids: string[]) => {
    try { localStorage.setItem("duya.coding.message-pins:" + targetActorId, JSON.stringify(ids)); } catch { /* keep in memory */ }
    setPinsState({ actorId: targetActorId, ids });
  };
  const prunePins = (targetActorId: string, entries: readonly StateEntryRecord[]) => {
    const existing = new Set(entries.map(e => e.entry_id));
    const currentPins = pinsState?.actorId === targetActorId ? pinsState.ids : localPins(targetActorId);
    const next = currentPins.filter(id => existing.has(id));
    if (next.length !== currentPins.length) savePins(targetActorId, next);
  };
  const togglePin = (entry: StateEntryRecord) => {
    if (!actorId || entry.kind !== "conversation.assistant_turn") return;
    const ids = pinned.includes(entry.entry_id)
      ? pinned.filter(id => id !== entry.entry_id) : [...pinned, entry.entry_id].slice(-24);
    savePins(actorId, ids);
  };

  const restoreDraft = (targetActorId: string, text: string) => {
    const seq = ++draftSeq.current;
    setRestoredDraft({ seq, actorId: targetActorId, text });
  };

  const openFork = (checkpoint: number, entryId?: string) => {
    if (!canFork || !projection) return;
    setForkRequest({ actorId: projection.actorId, checkpoint, entryId });
    setDialogError("");
    setNoticeError("");
  };

  const startEdit = (entry: StateEntryRecord) => {
    if (!canRewindSession || !projection || inFlight.current) return;
    const message = editableMessage(entry, projection.actorId, projection.cpSeq);
    if (!message) return;
    setForkRequest(undefined);
    setEditError("");
    setNoticeError("");
    setEditing({
      actorId: projection.actorId,
      entryId: entry.entry_id,
      checkpoint: message.checkpoint,
      text: message.text,
      key: nextOpKey(`coding-edit:${entry.entry_id}`),
    });
  };

  async function submitFork() {
    if (inFlight.current || !forkRequest || !hub || !activeHandle || activeHandle.actorId !== forkRequest.actorId) return;
    const current = activeHandle.store.getSnapshot();
    const entry = forkRequest.entryId ? current.entries.find(e => e.entry_id === forkRequest.entryId) : undefined;
    const checkpoint = forkRequest.entryId ? (entry && messageCheckpoint(entry, current.actorId, current.cpSeq)) : current.cpSeq;
    if (!canBranch(current) || checkpoint !== forkRequest.checkpoint) {
      setDialogError(zh ? "会话状态已变化，请关闭后重试。" : "The conversation changed. Close this dialog and try again.");
      return;
    }
    setDialogError("");
    setBusy(true);
    inFlight.current = true;
    let forkId: string | undefined;
    try {
      const fork = await activeHandle.fork({ atCpSeq: forkRequest.checkpoint });
      forkId = fork.actor_id;
      if (hub.getActive()?.actorId !== forkRequest.actorId) throw new Error("Session focus changed");
      await hub.openOrFocus(fork.actor_id);
      setForkRequest(undefined);
    } catch {
      if (forkId) {
        setForkRequest(undefined);
        setNoticeError(zh ? "分支已创建，但未能打开。请从会话列表打开新分支。" :
          "The branch was created, but could not be opened. Check the conversation list.");
      } else {
        setDialogError(zh ? "无法确认创建分支。请先检查会话列表，再尝试。" :
          "Could not confirm the branch was created. Check the conversation list before trying again.");
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function submitEdit() {
    if (inFlight.current || !editing || !activeHandle || activeHandle.actorId !== editing.actorId || !activeHandle.rewind) return;
    if (!editing.text.trim()) return;
    const current = activeHandle.store.getSnapshot();
    const entry = current.entries.find(e => e.entry_id === editing.entryId);
    const target = entry && editableMessage(entry, current.actorId, current.cpSeq);
    if (!canBranch(current) || !target || target.checkpoint !== editing.checkpoint) {
      setEditError(zh ? "会话状态已变化，请取消后重试。" : "The conversation changed. Cancel and try again.");
      return;
    }
    setEditError("");
    setBusy(true);
    inFlight.current = true;
    let rewound = false;
    try {
      await activeHandle.rewind({
        toCpSeq: editing.checkpoint,
        expectedCheckpointSeq: current.cpSeq,
        idempotencyKey: editing.key,
      });
      rewound = true;
      prunePins(editing.actorId, activeHandle.store.getSnapshot().entries);
      await activeHandle.send(encodeCodingInput(editing.text), `${editing.key}:send`);
      setEditing(undefined);
    } catch {
      if (rewound) {
        setEditing(undefined);
        restoreDraft(editing.actorId, editing.text);
        setNoticeError(zh ? "对话已回退，但消息未能发送。内容已保留在输入框，可直接重发。" :
          "Conversation rewound, but the message could not be sent. Your draft is restored in the input.");
      } else {
        setEditError(zh ? "无法回退并发送，请重试。" : "Could not rewind and send this message. Try again.");
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const busyRef = useRef(busy);
  busyRef.current = busy;
  const handlersRef = useRef({
    projActorId,
    projCpSeq,
    canRewindSession,
    lastUser,
    lastEditable,
    openFork,
    startEdit,
    submitEdit,
    togglePin,
  });
  handlersRef.current = {
    projActorId,
    projCpSeq,
    canRewindSession,
    lastUser,
    lastEditable,
    openFork,
    startEdit,
    submitEdit,
    togglePin,
  };

  const fork = useCallback(() => {
    const { projCpSeq: cp, openFork: open } = handlersRef.current;
    if (cp !== undefined) open(cp);
  }, []);
  const editLast = useCallback(() => {
    const { lastUser: user, lastEditable: editable, canRewindSession: canRewind, startEdit: start } = handlersRef.current;
    if (!user || !editable || !canRewind) return;
    start(user);
    const target = document.getElementById("duya-coding-message-" + user.entry_id);
    target?.scrollIntoView?.({ block: "center" });
  }, []);
  const canEdit = useCallback(
    (entry: StateEntryRecord) =>
      canRewindSession && projActorId !== undefined && projCpSeq !== undefined &&
      Boolean(editableMessage(entry, projActorId, projCpSeq)),
    [canRewindSession, projActorId, projCpSeq],
  );
  const canForkFrom = useCallback(
    (entry: StateEntryRecord) =>
      canFork && projActorId !== undefined && projCpSeq !== undefined &&
      messageCheckpoint(entry, projActorId, projCpSeq) !== undefined,
    [canFork, projActorId, projCpSeq],
  );
  const handleStartEdit = useCallback((entry: StateEntryRecord) => handlersRef.current.startEdit(entry), []);
  const setEditText = useCallback((text: string) => {
    if (!busyRef.current) setEditing(cur => cur ? { ...cur, text } : cur);
  }, []);
  const cancelEdit = useCallback(() => {
    if (!busyRef.current) { setEditing(undefined); setEditError(""); }
  }, []);
  const handleSubmitEdit = useCallback(() => handlersRef.current.submitEdit(), []);
  const forkFrom = useCallback((entry: StateEntryRecord) => {
    const { projActorId: actor, projCpSeq: cp, openFork: open } = handlersRef.current;
    if (actor === undefined || cp === undefined) return;
    const checkpoint = messageCheckpoint(entry, actor, cp);
    if (checkpoint !== undefined) open(checkpoint, entry.entry_id);
  }, []);
  const handleTogglePin = useCallback((entry: StateEntryRecord) => handlersRef.current.togglePin(entry), []);

  const activeEditing = editing && (busy || (editing.actorId === projActorId && canRewindSession)) ? editing : undefined;
  const hasProjection = Boolean(enabled && projection);
  const canEditLast = Boolean(canRewindSession && lastEditable);
  const editingEntryId = activeEditing?.entryId;
  const editText = activeEditing?.text ?? "";
  const editBusy = busy && Boolean(activeEditing);
  const activeEditError = activeEditing ? editError : "";

  // Stabilize context value so streaming deltas do not re-render every message action consumer.
  const actions = useMemo<BranchActions | undefined>(() => {
    if (!hasProjection) return undefined;
    return {
      fork,
      canFork,
      canEditLast,
      blockedReason,
      editLast,
      canEdit,
      canForkFrom,
      startEdit: handleStartEdit,
      editingEntryId,
      editText,
      editBusy,
      editError: activeEditError,
      setEditText,
      cancelEdit,
      submitEdit: handleSubmitEdit,
      forkFrom,
      restoredDraft,
      pinned,
      togglePin: handleTogglePin,
    };
  }, [
    hasProjection,
    fork,
    canFork,
    canEditLast,
    blockedReason,
    editLast,
    canEdit,
    canForkFrom,
    handleStartEdit,
    editingEntryId,
    editText,
    editBusy,
    activeEditError,
    setEditText,
    cancelEdit,
    handleSubmitEdit,
    forkFrom,
    restoredDraft,
    pinned,
    handleTogglePin,
  ]);

  return <SessionBranchContext.Provider value={actions}>
    {children}
    {forkRequest && (busy || forkRequest.actorId === projection?.actorId) && (
      <Dialog title={zh ? "创建会话分支" : "Fork conversation"}
        onClose={() => { if (!busy) setForkRequest(undefined); }} className={styles.dialog}>
        <form onSubmit={event => { event.preventDefault(); void submitFork(); }}>
          <p>{zh ? "从选定位置另开独立会话，原会话和工作区文件保持不变。" : "Start a separate conversation from this point. The original conversation and workspace files stay unchanged."}</p>
          {dialogError && <div role="alert">{dialogError}</div>}
          <div className="duya-dialog-footer">
            <Button type="button" tone="neutral" disabled={busy} onClick={() => setForkRequest(undefined)}>{zh ? "取消" : "Cancel"}</Button>
            <Button type="submit" tone="primary" disabled={busy || !canFork} data-duya-dialog-focus>
              {busy ? (zh ? "正在创建…" : "Creating…") : (zh ? "创建分支" : "Create branch")}
            </Button>
          </div>
        </form>
      </Dialog>
    )}
    {!forkRequest && noticeError && <div className={styles.notice} role="alert">{noticeError}{" "}
      <Button type="button" tone="quiet" onClick={() => setNoticeError("")}>{zh ? "关闭" : "Dismiss"}</Button>
    </div>}
  </SessionBranchContext.Provider>;
}
