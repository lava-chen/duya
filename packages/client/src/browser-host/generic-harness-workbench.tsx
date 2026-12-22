import "./generic-harness-workbench.css";
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { ActorStatus, StateEntryRecord } from "@duya-ai/protocol";
import type {
  CreateSessionInput,
  EphemeralCallState,
  OpenSessionHandle,
  SessionPresentation,
  SessionProjection,
  SessionSummary,
} from "@duya/plugin/session";
import type { HostContext } from "@duya/ui";
import { Button, Icon, IconButton } from "@duya/ui/primitives";
import { createInitialProjection, reduceSessionProjection } from "../core/index.js";
import type { PluginItem } from "./configuration";

export type GenericMessageRole = "user" | "assistant" | "system" | "event";

export interface GenericMessage {
  readonly id: string;
  readonly seq: number;
  readonly role: GenericMessageRole;
  readonly kind: string;
  readonly text: string;
  readonly raw: unknown;
  readonly createdAtMs: number;
}

export interface GenericHarnessProjection extends SessionProjection {
  readonly messages: readonly GenericMessage[];
}

const textPayloadKeys = ["text", "content", "message", "reply", "output", "echo"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function detectRole(kind: string, data: unknown): GenericMessageRole {
  if (isRecord(data) && typeof data.role === "string") {
    const role = data.role.toLowerCase();
    if (role === "user" || role === "human") return "user";
    if (role === "assistant" || role === "agent" || role === "model") return "assistant";
    if (role === "system") return "system";
  }
  const normalized = kind.toLowerCase();
  if (
    (normalized.includes("user") || normalized.includes("input") || normalized.includes("prompt")) &&
    !normalized.includes("assistant") &&
    !normalized.includes("model")
  ) {
    return "user";
  }
  if (
    normalized.includes("assistant") ||
    normalized.includes("reply") ||
    normalized.includes("output") ||
    normalized.includes("response") ||
    normalized.includes("echo") ||
    normalized.includes("message")
  ) {
    return "assistant";
  }
  if (normalized.includes("system")) return "system";
  return "event";
}

function extractTextFromValue(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (depth > 2) return "";
  if (Array.isArray(value)) {
    const parts = value
      .map(item => {
        if (typeof item === "string") return item;
        if (isRecord(item)) {
          if (typeof item.text === "string") return item.text;
          if (typeof item.content === "string") return item.content;
        }
        return "";
      })
      .filter(Boolean);
    return parts.join("\n");
  }
  if (isRecord(value)) {
    for (const key of textPayloadKeys) {
      const candidate = extractTextFromValue(value[key], depth + 1);
      if (candidate) return candidate;
    }
  }
  return "";
}

export function projectGenericEntries(entries: readonly StateEntryRecord[]): GenericMessage[] {
  return entries.map(entry => ({
    id: entry.entry_id,
    seq: entry.entry_seq,
    role: detectRole(entry.kind, entry.data),
    kind: entry.kind,
    text: extractTextFromValue(entry.data),
    raw: entry.data,
    createdAtMs: entry.created_at_ms,
  }));
}

export const genericPresentation: SessionPresentation<GenericHarnessProjection> = {
  initialize(actorId, protocol, status, traits) {
    return {
      ...createInitialProjection(actorId, protocol, status, traits),
      messages: [],
    };
  },
  reduce(state, action) {
    const next = reduceSessionProjection(state, action);
    if (next === state) return state;
    const messages = next.entries === state.entries ? state.messages : projectGenericEntries(next.entries);
    return { ...next, messages };
  },
};

function streamingTextForCall(call: EphemeralCallState): string {
  if (call.text) return call.text;
  if (call.stdout || call.stderr) return [call.stdout, call.stderr].filter(Boolean).join("\n");
  if (call.rawChunks.length > 0) {
    return call.rawChunks
      .map(chunk => extractTextFromValue(chunk) || (typeof chunk === "string" ? chunk : JSON.stringify(chunk)))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function formatStatus(status: ActorStatus, zh: boolean): string {
  if (!zh) return status;
  const labels: Record<ActorStatus, string> = {
    CREATED: "已创建",
    STARTING: "正在启动",
    ACTIVE: "运行中",
    PARKED: "休眠中",
    STOPPING: "正在停止",
    TERMINATED: "已结束",
    FAILED: "失败",
  };
  return labels[status];
}

function formatRole(role: GenericMessageRole, kind: string, zh: boolean): string {
  if (role === "user") return zh ? "用户" : "User";
  if (role === "assistant") return "Assistant";
  if (role === "system") return zh ? "系统" : "System";
  return kind;
}

function GenericSessionBody({
  session,
  summary,
  zh,
  onError,
}: {
  session: OpenSessionHandle<GenericHarnessProjection>;
  summary?: SessionSummary;
  zh: boolean;
  onError: (error: unknown) => void;
}) {
  const state = useSyncExternalStore(session.store.subscribe, session.store.getSnapshot);
  const messages = Array.isArray(state.messages) ? state.messages : projectGenericEntries(state.entries);
  const streaming = useMemo(
    () =>
      Object.values(state.ephemeralByCallId)
        .map(call => ({ id: call.callId, text: streamingTextForCall(call) }))
        .filter(item => item.text.length > 0),
    [state.ephemeralByCallId],
  );
  const hasContent = messages.length > 0 || streaming.length > 0;

  return (
    <>
      {state.pendingTraps.length > 0 && (
        <section className="duya-generic-traps" aria-label={zh ? "待审批" : "Pending approvals"}>
          {state.pendingTraps.map(trap => (
            <div key={trap.trap_id} className="duya-generic-trap">
              <code>
                {trap.resource}:{trap.action}
              </code>
              <div className="duya-generic-trap-actions">
                <Button onClick={() => void session.approveTrap(trap.trap_id).catch(onError)}>
                  {zh ? "批准" : "Approve"}
                </Button>
                <Button onClick={() => void session.denyTrap(trap.trap_id).catch(onError)}>
                  {zh ? "拒绝" : "Deny"}
                </Button>
              </div>
            </div>
          ))}
        </section>
      )}
      <div className="duya-generic-timeline" role="log" aria-live="polite">
        <div className="duya-generic-timeline-inner">
          {!hasContent ? (
            <div className="duya-generic-empty">
              <h2>{summary?.title || session.actorId}</h2>
              <p>{zh ? "暂无消息" : "No messages yet"}</p>
            </div>
          ) : (
            <>
              {messages.map(message => (
                <article key={message.id} className="duya-generic-message" data-role={message.role}>
                  <header className="duya-generic-message-meta">
                    <span className="duya-generic-message-role">{formatRole(message.role, message.kind, zh)}</span>
                    {message.role !== "event" && <span>{message.kind}</span>}
                    <span>#{message.seq}</span>
                  </header>
                  {message.text && <p className="duya-generic-message-text">{message.text}</p>}
                  <details className="duya-generic-raw">
                    <summary>{zh ? "原始 JSON" : "Raw JSON"}</summary>
                    <pre>{JSON.stringify(message.raw, null, 2)}</pre>
                  </details>
                </article>
              ))}
              {streaming.map(item => (
                <article key={item.id} className="duya-generic-message" data-role="assistant" data-streaming="true">
                  <header className="duya-generic-message-meta">
                    <span className="duya-generic-message-role">{zh ? "正在输出…" : "Streaming…"}</span>
                  </header>
                  <p className="duya-generic-message-text">{item.text}</p>
                </article>
              ))}
            </>
          )}
        </div>
      </div>
    </>
  );
}

export function GenericHarnessWorkbench({ plugin, host }: { plugin: PluginItem; host: HostContext }) {
  const zh = host.locale.toLowerCase().startsWith("zh");
  const harnessName = plugin.harness ?? plugin.id;
  const protocolId = plugin.protocol ?? `${plugin.id}/v1`;
  const hub = useMemo(
    () =>
      host.sessions.createHub(genericPresentation, {
        includeSession: summary => summary.harnessName === harnessName,
      }),
    [host.sessions, harnessName],
  );
  const snapshot = useSyncExternalStore(hub.subscribe, hub.getSnapshot);
  const sessions = useMemo(
    () => snapshot.summaries.filter(summary => summary.harnessName === harnessName),
    [snapshot.summaries, harnessName],
  );
  const [draftingNew, setDraftingNew] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [workspace, setWorkspace] = useState<string | null>(null);
  const [text, setText] = useState("");
  const appliedDraftId = useRef<string | null>(null);

  const showError = useCallback((cause: unknown) => {
    if (cause instanceof Error && cause.name === "AbortError") return;
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void hub
      .refreshSummaries()
      .then(list => {
        if (!live) return;
        const initialId = host.sidebar?.initialSessionId;
        if (initialId && list.some(item => item.harnessName === harnessName && item.actorId === initialId)) {
          return hub.openOrFocus(initialId);
        }
        return undefined;
      })
      .catch(cause => {
        if (live) showError(cause);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
      void hub.dispose();
    };
  }, [hub, harnessName, host.sidebar?.initialSessionId, showError]);

  useEffect(() => {
    const draft = host.newConversationDraft;
    if (!draft || appliedDraftId.current === draft.id) return;
    appliedDraftId.current = draft.id;
    setText(draft.text);
    setDraftingNew(true);
    draft.acknowledge();
  }, [host.newConversationDraft]);

  const activeSession = draftingNew ? null : hub.getActive();
  const activeSummary = activeSession ? sessions.find(item => item.actorId === activeSession.actorId) : undefined;
  const activeStatus = activeSession
    ? (snapshot.activeActorId === activeSession.actorId ? snapshot.activeProjection?.status : undefined) ??
      activeSummary?.status
    : undefined;
  const canCancel = activeSession !== null && (activeStatus === "ACTIVE" || activeStatus === "STARTING");

  const reportNavigation = host.sidebar?.reportNavigation;
  useEffect(() => {
    if (!reportNavigation) return;
    reportNavigation({
      title: activeSummary?.title || plugin.name,
      sessionId: activeSession?.actorId,
      openSession: async sessionId => {
        setDraftingNew(false);
        setError("");
        await hub.openOrFocus(sessionId);
      },
    });
  }, [reportNavigation, activeSummary?.title, activeSession?.actorId, plugin.name, hub]);

  const refresh = () => {
    setError("");
    setLoading(true);
    void hub
      .refreshSummaries()
      .catch(showError)
      .finally(() => setLoading(false));
  };

  const openSession = (actorId: string) => {
    setError("");
    setDraftingNew(false);
    void hub.openOrFocus(actorId).catch(showError);
  };

  const startNew = () => {
    setError("");
    setDraftingNew(true);
  };

  const pickWorkspace = async () => {
    if (!host.bridge.chooseDirectory) return;
    setError("");
    try {
      const selected = await host.bridge.chooseDirectory();
      if (selected) setWorkspace(selected);
    } catch (cause) {
      showError(cause);
    }
  };

  const cancelRun = () => {
    if (!activeSession) return;
    setError("");
    void activeSession.cancel("user_cancelled").catch(showError);
  };

  const send = async () => {
    const prompt = text.trim();
    if (!prompt || sending) return;
    setError("");
    setSending(true);
    try {
      let target = activeSession;
      if (!target) {
        const input: CreateSessionInput = {
          harnessSpec: { type: "template", name: harnessName },
          protocol: protocolId,
          ...(workspace ? { environment: host.sessions.workspaceBinding(workspace) } : {}),
          grants: [],
        };
        const actorId = await hub.createAndFocus(input);
        setDraftingNew(false);
        target = hub.getHandle(actorId) ?? (await hub.openOrFocus(actorId));
      }
      await target.send({ text: prompt, prompt });
      setText("");
    } catch (cause) {
      showError(cause);
    } finally {
      setSending(false);
    }
  };

  const onComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  const sidebarContent = (
    <section className="duya-generic-sidebar" aria-label={plugin.name} aria-busy={loading}>
      <header>
        <span className="duya-generic-sidebar-title" title={plugin.name}>
          {plugin.name}
        </span>
        <IconButton icon="plus" label={zh ? "新建会话" : "New session"} onClick={startNew} />
        <IconButton icon="refresh" label={zh ? "刷新会话" : "Refresh sessions"} onClick={refresh} disabled={loading} />
      </header>
      {sessions.length === 0 ? (
        <p className="duya-generic-sidebar-empty">{loading ? (zh ? "正在加载…" : "Loading…") : zh ? "暂无会话" : "No sessions"}</p>
      ) : (
        <ul>
          {sessions.map(item => {
            const status = item.actorId === snapshot.activeActorId ? snapshot.activeProjection?.status ?? item.status : item.status;
            const current = !draftingNew && snapshot.activeActorId === item.actorId;
            return (
              <li key={item.actorId}>
                <button
                  type="button"
                  aria-current={current ? "true" : undefined}
                  onClick={() => openSession(item.actorId)}
                >
                  <span className="duya-generic-dot" data-status={status} aria-hidden="true" />
                  <span className="duya-generic-session-title" title={item.title || item.actorId}>
                    {item.title || item.actorId}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );

  return (
    <section className="duya-generic-workbench" aria-label={plugin.name}>
      {host.sidebar?.mount && createPortal(sidebarContent, host.sidebar.mount)}
      <header className="duya-generic-header">
        <h1 className="duya-generic-header-title">
          {activeSession ? activeSummary?.title || activeSession.actorId : plugin.name}
        </h1>
        {activeStatus && (
          <span className="duya-generic-status" data-status={activeStatus}>
            {formatStatus(activeStatus, zh)}
          </span>
        )}
        <div className="duya-generic-header-actions">
          {workspace && (
            <span className="duya-generic-workspace-path" title={workspace}>
              {workspace}
            </span>
          )}
          {host.bridge.chooseDirectory && !activeSession && (
            <Button onClick={() => void pickWorkspace()}>
              <Icon name="folder" size="sm" />
              {zh ? "选择工作区" : "Workspace"}
            </Button>
          )}
          {canCancel && (
            <Button onClick={cancelRun}>
              <Icon name="stop" size="sm" />
              {zh ? "取消" : "Cancel"}
            </Button>
          )}
        </div>
      </header>
      {error && (
        <p className="duya-generic-error" role="alert">
          {error}
        </p>
      )}
      {activeSession ? (
        <GenericSessionBody
          key={activeSession.actorId}
          session={activeSession}
          summary={activeSummary}
          zh={zh}
          onError={showError}
        />
      ) : (
        <div className="duya-generic-timeline">
          <div className="duya-generic-timeline-inner">
            <div className="duya-generic-empty">
              <h2>{plugin.name}</h2>
              <p>{protocolId}</p>
            </div>
          </div>
        </div>
      )}
      <div className="duya-generic-composer-wrap">
        <div className="duya-generic-composer">
          <textarea
            aria-label={zh ? "发送消息" : "Message"}
            placeholder={zh ? "输入消息…" : "Send a message…"}
            rows={2}
            value={text}
            disabled={sending}
            onChange={event => setText(event.target.value)}
            onKeyDown={onComposerKeyDown}
          />
          <Button
            tone="primary"
            aria-label={zh ? "发送" : "Send"}
            disabled={!text.trim() || sending}
            onClick={() => void send()}
          >
            <Icon name="send" size="sm" />
            {zh ? "发送" : "Send"}
          </Button>
        </div>
      </div>
    </section>
  );
}
