import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AgentUiPlugin, HostContext } from "@duya/ui";
import type { OpenSessionHandle, SessionSummary } from "@duya/plugin/session";
import type { JsonValue } from "@duya-ai/protocol";
import {
  coordinatorPresentation,
  type CoordinatorSessionProjection,
} from "../presentation.js";

function CoordinatorProjectView({ host }: { host: HostContext }) {
  const client = useMemo(
    () => host.sessions.withPresentation(coordinatorPresentation),
    [host.sessions],
  );
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [projection, setProjection] = useState<CoordinatorSessionProjection | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const handleRef = useRef<OpenSessionHandle<CoordinatorSessionProjection> | null>(null);

  useEffect(() => {
    let cancelled = false;
    void client.listSessionSummaries().then((list) => {
      if (cancelled) return;
      const coordSessions = list.filter((s) => s.protocol === "duya.coordinator/v1");
      setSessions(coordSessions);
      if (!activeId && coordSessions[0]) {
        setActiveId(coordSessions[0].actorId);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [client, activeId]);

  useEffect(() => {
    if (!activeId) {
      handleRef.current = null;
      setProjection(null);
      return;
    }
    let disposed = false;
    let unsub: (() => void) | undefined;
    let closeHandle: (() => Promise<void>) | undefined;

    void client.openSession(activeId).then((handle) => {
      if (disposed) {
        void handle.close();
        return;
      }
      handleRef.current = handle;
      closeHandle = () => handle.close();
      setProjection(handle.store.getSnapshot());
      unsub = handle.store.subscribe(() => {
        setProjection(handle.store.getSnapshot());
      });
    }).catch(() => {});

    return () => {
      disposed = true;
      handleRef.current = null;
      unsub?.();
      void closeHandle?.();
    };
  }, [client, activeId]);

  const sendPayload = async (payload: JsonValue) => {
    const handle = handleRef.current;
    if (!handle) return;
    setSending(true);
    try {
      await handle.send(payload);
    } catch (err) {
      host.notify(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || !activeId) return;
    setInput("");
    await sendPayload({ kind: "project.message", text });
  };

  const tasks = Object.values(projection?.tasks ?? {});

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 340px",
        height: "100%",
        background: "var(--bg-canvas, var(--background))",
        color: "var(--text-primary, var(--foreground))",
        fontFamily: "var(--font-sans, system-ui, sans-serif)",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", minHeight: 0, borderRight: "1px solid var(--border-subtle, var(--border))" }}>
        <header
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 16px",
            borderBottom: "1px solid var(--border-subtle, var(--border))",
          }}
        >
          <select
            aria-label="Project session"
            value={activeId ?? ""}
            onChange={(e) => setActiveId(e.target.value || null)}
            style={{
              background: "var(--bg-surface, var(--card))",
              color: "inherit",
              border: "1px solid var(--border-subtle, var(--border))",
              borderRadius: 6,
              padding: "4px 8px",
            }}
          >
            {sessions.length === 0 && <option value="">No active projects</option>}
            {sessions.map((s) => (
              <option key={s.actorId} value={s.actorId}>
                {s.title || s.actorId}
              </option>
            ))}
          </select>
          {projection && (
            <span
              style={{
                fontSize: 12,
                padding: "2px 8px",
                borderRadius: 999,
                background: "var(--bg-surface, var(--muted))",
              }}
            >
              {projection.phase} · w{projection.wave}
            </span>
          )}
        </header>

        <div style={{ flex: 1, overflowY: "auto", padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
          {(projection?.replies ?? []).map((item) => (
            <div
              key={item.seq}
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                background: "var(--bg-surface, var(--card))",
                border: "1px solid var(--border-subtle, var(--border))",
                whiteSpace: "pre-wrap",
                fontSize: 13,
              }}
            >
              {item.message}
            </div>
          ))}
          {(projection?.questions ?? []).map((q) => (
            <div
              key={q.seq}
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--accent, currentColor)",
                fontSize: 13,
              }}
            >
              <strong>{q.question}</strong>
              {q.options.length > 0 && (
                <div style={{ marginTop: 6, display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {q.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => void sendPayload({ kind: "project.message", text: opt })}
                      style={{
                        padding: "4px 8px",
                        borderRadius: 6,
                        border: "1px solid var(--border-subtle, var(--border))",
                        background: "transparent",
                        color: "inherit",
                        cursor: "pointer",
                      }}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          style={{
            display: "flex",
            gap: 8,
            padding: 12,
            borderTop: "1px solid var(--border-subtle, var(--border))",
          }}
        >
          <input
            aria-label="Project instruction"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Message Project Coordinator..."
            disabled={!activeId || sending}
            style={{
              flex: 1,
              padding: "8px 10px",
              borderRadius: 6,
              border: "1px solid var(--border-subtle, var(--border))",
              background: "var(--bg-surface, var(--card))",
              color: "inherit",
            }}
          />
          <button
            type="submit"
            disabled={!activeId || sending || !input.trim()}
            style={{
              padding: "8px 14px",
              borderRadius: 6,
              border: "none",
              background: "var(--accent, #2563eb)",
              color: "#fff",
              cursor: "pointer",
            }}
          >
            Send
          </button>
        </form>
      </div>

      <aside style={{ overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        {tasks.map((task) => (
          <div
            key={task.id}
            style={{
              padding: 10,
              borderRadius: 8,
              background: "var(--bg-surface, var(--card))",
              border: "1px solid var(--border-subtle, var(--border))",
              fontSize: 12,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 600 }}>
              <span>{task.id}</span>
              <span>{task.status}</span>
            </div>
            {task.worktreePath && (
              <div style={{ marginTop: 4, opacity: 0.75, wordBreak: "break-all" }}>{task.worktreePath}</div>
            )}
            {task.changedFiles.length > 0 && (
              <div style={{ marginTop: 4 }}>{task.changedFiles.join(", ")}</div>
            )}
            {task.worktreePath && (
              <div style={{ marginTop: 8, display: "flex", gap: 6 }}>
                {(["diff", "apply", "cleanup"] as const).map((action) => (
                  <button
                    key={action}
                    type="button"
                    onClick={() => void sendPayload({ kind: "project.worktree", task_id: task.id, action })}
                    style={{
                      padding: "3px 8px",
                      borderRadius: 4,
                      border: "1px solid var(--border-subtle, var(--border))",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                      fontSize: 11,
                    }}
                  >
                    {action}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}

        {(projection?.pendingTraps ?? []).map((trap) => (
          <div
            key={trap.trap_id}
            style={{
              padding: 10,
              borderRadius: 8,
              border: "1px solid var(--warning, #d97706)",
              fontSize: 12,
            }}
          >
            <div style={{ fontWeight: 600 }}>Trap: {trap.resource}:{trap.action}</div>
            <div style={{ marginTop: 8, display: "flex", gap: 6 }}>
              <button
                type="button"
                onClick={() => void handleRef.current?.approveTrap(trap.trap_id)}
                style={{ padding: "4px 8px", borderRadius: 4, cursor: "pointer" }}
              >
                Approve
              </button>
              <button
                type="button"
                onClick={() => void handleRef.current?.denyTrap(trap.trap_id)}
                style={{ padding: "4px 8px", borderRadius: 4, cursor: "pointer" }}
              >
                Deny
              </button>
            </div>
          </div>
        ))}
      </aside>
    </div>
  );
}

export const coordinatorUi: AgentUiPlugin = {
  id: "builtin:duya-coordinator",
  name: "Coordinator",
  View: CoordinatorProjectView,
};

export default coordinatorUi;
