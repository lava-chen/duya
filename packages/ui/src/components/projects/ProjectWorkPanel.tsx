"use client";

import React, { useMemo, useState } from "react";
import {
  ArrowRightIcon,
  CheckCircleIcon,
  CircleIcon,
  HandIcon,
  XCircleIcon,
} from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { useProjectWorkspaceStore, isLocalUserLease } from "@/stores/project-workspace-store";
import { useTranslation } from "@/hooks/useTranslation";
import type { TranslationKey } from "@/i18n";

/**
 * ProjectWorkPanel — the project state & continuity rail beside the coordinator
 * conversation.
 *
 * Organized into three focused tabs so the layout explains the project state
 * without redundant prose:
 *   - Work: current state, tasks (with explicit acceptance controls), and
 *     working sessions (live status, read-only open, takeover & inline hand-back).
 *   - Activity: chronological durable project activity feed.
 *   - Memory: durable decisions and project memory candidates/active entries
 *     with explicit user review controls.
 */

interface ProjectWorkPanelProps {
  /** Open a working session. The caller decides whether it opens read-only. */
  onOpenSession: (sessionId: string) => void;
  /** Take a working session over, so the user can work in it directly. */
  onTakeOver: (sessionId: string) => void;
}

type PanelTab = "work" | "activity" | "memory";

const SESSION_STATUS_LABELS: Record<string, TranslationKey> = {
  STREAMING: "project.workspace.statusRunning",
  STARTING: "project.workspace.statusRunning",
  PENDING: "project.workspace.statusRunning",
  IDLE: "project.workspace.statusIdle",
  COMPLETED: "project.workspace.statusDone",
  ERROR: "project.workspace.statusError",
  CRASHED: "project.workspace.statusError",
};

const TASK_STATUS_LABELS: Record<string, TranslationKey> = {
  pending: "project.workspace.taskPending",
  in_progress: "project.workspace.taskInProgress",
  completed: "project.workspace.taskCompleted",
};

function formatCompactTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ts));
}

export function ProjectWorkPanel({ onOpenSession, onTakeOver }: ProjectWorkPanelProps) {
  const { t } = useTranslation();
  const snapshot = useProjectWorkspaceStore((s) => s.snapshot);
  const continuity = useProjectWorkspaceStore((s) => s.continuity);
  const sessionStatuses = useProjectWorkspaceStore((s) => s.sessionStatuses);
  const leases = useProjectWorkspaceStore((s) => s.leases);
  const releaseLease = useProjectWorkspaceStore((s) => s.releaseLease);
  const setTaskAcceptance = useProjectWorkspaceStore((s) => s.setTaskAcceptance);
  const updateDecision = useProjectWorkspaceStore((s) => s.updateDecision);
  const updateMemory = useProjectWorkspaceStore((s) => s.updateMemory);
  const [activeTab, setActiveTab] = useState<PanelTab>("work");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const workSessions = snapshot?.workSessions ?? [];
  const tasks = snapshot?.tasks ?? [];
  const decisions = continuity?.decisions ?? [];
  const memories = continuity?.memories ?? [];
  const activity = continuity?.activity ?? [];

  /** Acceptance status lookup from continuity snapshot (fallback when state omits it). */
  const acceptanceByTaskId = useMemo(() => {
    const map = new Map<string, "pending" | "accepted" | "rejected">();
    for (const row of continuity?.tasks ?? []) {
      map.set(row.link.taskId, row.link.acceptanceStatus);
    }
    return map;
  }, [continuity?.tasks]);

  /** The task a working session executes, by task id. */
  const taskById = useMemo(() => {
    const map = new Map<string, (typeof tasks)[number]>();
    for (const task of tasks) map.set(task.taskId, task);
    return map;
  }, [tasks]);

  const pendingReviewCount = useMemo(() => {
    const pendingDecisions = decisions.filter((d) => d.status === "proposed").length;
    const pendingMemories = memories.filter((m) => m.status === "candidate").length;
    return pendingDecisions + pendingMemories;
  }, [decisions, memories]);

  if (!snapshot) return null;

  const runAction = async (key: string, fn: () => Promise<unknown>) => {
    setBusyKey(key);
    try {
      await fn();
    } finally {
      setBusyKey((cur) => (cur === key ? null : cur));
    }
  };

  return (
    <aside
      data-testid="project-work-panel"
      className="flex h-full w-[340px] shrink-0 flex-col overflow-hidden"
      style={{ borderLeft: "1px solid var(--border)", backgroundColor: "var(--surface)" }}
    >
      {/* Compact segmented tab bar */}
      <div
        role="tablist"
        aria-label={t("project.workspace.tasks")}
        className="flex items-center gap-1 px-3 py-2 shrink-0"
        style={{ borderBottom: "1px solid var(--border)" }}
      >
        {(
          [
            { id: "work" as const, label: t("project.workspace.tabWork"), count: tasks.length + workSessions.length, highlight: false },
            { id: "activity" as const, label: t("project.workspace.tabActivity"), count: activity.length, highlight: false },
            { id: "memory" as const, label: t("project.workspace.tabMemory"), count: pendingReviewCount || decisions.length + memories.length, highlight: pendingReviewCount > 0 },
          ] as const
        ).map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setActiveTab(tab.id)}
              className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
              style={{
                backgroundColor: selected ? "var(--surface-hover)" : "transparent",
                color: selected ? "var(--text)" : "var(--muted)",
              }}
            >
              <span>{tab.label}</span>
              {tab.count > 0 && (
                <span
                  className="rounded-full px-1.5 py-0.2 text-[10px]"
                  style={{
                    backgroundColor: tab.highlight ? "var(--accent-soft, var(--surface-hover))" : "var(--bg)",
                    color: tab.highlight ? "var(--accent, var(--text))" : "var(--muted)",
                  }}
                >
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        {activeTab === "work" && (
          <>
            {continuity?.state && (
              <section className="px-4 py-3" style={{ borderBottom: "1px solid var(--border)" }}>
                <div className="text-xs font-medium" style={{ color: "var(--text)" }}>
                  {continuity.state.currentState}
                </div>
                {continuity.state.nextStep && (
                  <div className="mt-1 text-xs" style={{ color: "var(--muted)" }}>
                    {t("project.workspace.nextStep")}: {continuity.state.nextStep}
                  </div>
                )}
              </section>
            )}

            <section className="px-4 py-3" style={{ borderBottom: "1px solid var(--border)" }}>
              <h3 className="text-xs font-medium uppercase tracking-wide" style={{ color: "var(--muted)" }}>
                {t("project.workspace.tasks")}
              </h3>
              {tasks.length === 0 ? (
                <p className="mt-2 text-xs" style={{ color: "var(--muted)" }}>
                  {t("project.workspace.noTasks")}
                </p>
              ) : (
                <ul className="mt-2 flex flex-col gap-2">
                  {tasks.map((task) => {
                    const statusKey = TASK_STATUS_LABELS[task.status] ?? "project.workspace.taskUnknown";
                    const done = task.status === "completed";
                    const acceptance = task.acceptanceStatus ?? acceptanceByTaskId.get(task.taskId) ?? "pending";
                    const needsReview = done && acceptance === "pending";
                    const taskBusy = busyKey === `task:${task.taskId}`;

                    return (
                      <li
                        key={task.taskId}
                        className="rounded-lg px-2.5 py-2 text-sm"
                        style={{ border: "1px solid var(--border)" }}
                      >
                        <div className="flex items-start gap-2">
                          <span
                            className="mt-0.5 shrink-0"
                            style={{
                              color:
                                acceptance === "accepted"
                                  ? "var(--success, var(--accent))"
                                  : acceptance === "rejected"
                                    ? "var(--error)"
                                    : done
                                      ? "var(--accent, var(--text))"
                                      : "var(--muted)",
                            }}
                          >
                            {acceptance === "rejected" ? (
                              <XCircleIcon size={14} />
                            ) : done || acceptance === "accepted" ? (
                              <CheckCircleIcon size={14} />
                            ) : (
                              <CircleIcon size={14} />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate" style={{ color: "var(--text)" }} title={task.subject}>
                              {task.subject || task.taskId}
                            </span>
                            <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs" style={{ color: "var(--muted)" }}>
                              <span>{t(statusKey)}</span>
                              {acceptance === "accepted" && (
                                <span
                                  className="rounded-full px-1.5 py-0.2 text-[10px]"
                                  style={{ backgroundColor: "var(--accent-soft, var(--surface-hover))", color: "var(--success, var(--accent))" }}
                                >
                                  {t("project.workspace.acceptanceAccepted")}
                                </span>
                              )}
                              {acceptance === "rejected" && (
                                <span
                                  className="rounded-full px-1.5 py-0.2 text-[10px]"
                                  style={{ backgroundColor: "var(--error-soft)", color: "var(--error)" }}
                                >
                                  {t("project.workspace.acceptanceRejected")}
                                </span>
                              )}
                              {needsReview && (
                                <span
                                  className="rounded-full px-1.5 py-0.2 text-[10px]"
                                  style={{ backgroundColor: "var(--accent-soft, var(--surface-hover))", color: "var(--accent, var(--text))" }}
                                >
                                  {t("project.workspace.acceptancePending")}
                                </span>
                              )}
                              {task.workSessionId && (
                                <button
                                  type="button"
                                  onClick={() => onOpenSession(task.workSessionId!)}
                                  className="underline-offset-2 hover:underline"
                                  style={{ color: "var(--muted)" }}
                                >
                                  · {task.workSessionId.slice(0, 8)}
                                </button>
                              )}
                            </span>
                          </span>
                        </div>
                        {(needsReview || acceptance === "rejected") && (
                          <div className="mt-2 flex items-center gap-1.5 pl-5">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={taskBusy}
                              onClick={() => void runAction(`task:${task.taskId}`, () => setTaskAcceptance(task.taskId, "accepted"))}
                            >
                              {t("project.workspace.accept")}
                            </Button>
                            {acceptance !== "rejected" && (
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={taskBusy}
                                onClick={() => void runAction(`task:${task.taskId}`, () => setTaskAcceptance(task.taskId, "rejected"))}
                              >
                                {t("project.workspace.reject")}
                              </Button>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="px-4 py-3">
              <h3 className="text-xs font-medium uppercase tracking-wide" style={{ color: "var(--muted)" }}>
                {t("project.workspace.workSessions")}
              </h3>
              {workSessions.length === 0 ? (
                <p className="mt-2 text-xs" style={{ color: "var(--muted)" }}>
                  {t("project.workspace.noWorkSessions")}
                </p>
              ) : (
                <ul className="mt-2 flex flex-col gap-2">
                  {workSessions.map((session) => {
                    const liveStatus = sessionStatuses[session.sessionId];
                    const statusKey = liveStatus
                      ? SESSION_STATUS_LABELS[liveStatus] ?? "project.workspace.statusUnknown"
                      : "project.workspace.statusUnknown";
                    const running = liveStatus === "STREAMING" || liveStatus === "STARTING";
                    const lease = leases[session.sessionId];
                    const held = isLocalUserLease(lease);
                    const heldByOther = lease != null && !held;
                    const task = session.taskId ? taskById.get(session.taskId) : undefined;
                    const sessionBusy = busyKey === `lease:${session.sessionId}`;

                    return (
                      <li
                        key={session.sessionId}
                        data-testid="project-work-session"
                        className="rounded-lg px-2.5 py-2"
                        style={{ border: "1px solid var(--border)" }}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px]"
                            style={{
                              backgroundColor: running ? "var(--accent-soft, var(--surface-hover))" : "var(--surface-hover)",
                              color: running ? "var(--accent, var(--text))" : "var(--muted)",
                            }}
                          >
                            {t(statusKey)}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-sm" style={{ color: "var(--text)" }} title={session.title}>
                            {session.title || session.sessionId}
                          </span>
                        </div>
                        {task && (
                          <div className="mt-1 truncate text-xs" style={{ color: "var(--muted)" }} title={task.subject}>
                            {task.subject}
                          </div>
                        )}
                        {heldByOther && (
                          <div className="mt-1 text-xs" style={{ color: "var(--warning, var(--muted))" }}>
                            {t("project.workspace.heldByOther")}
                          </div>
                        )}
                        <div className="mt-2 flex items-center gap-2">
                          <Button variant="ghost" size="sm" onClick={() => onOpenSession(session.sessionId)}>
                            {t("project.workspace.open")}
                            <ArrowRightIcon size={12} />
                          </Button>
                          {held ? (
                            <>
                              <span
                                className="inline-flex items-center gap-1 text-xs"
                                style={{ color: "var(--accent, var(--muted))" }}
                              >
                                <HandIcon size={12} />
                                {t("project.workspace.holding")}
                              </span>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={sessionBusy}
                                onClick={() =>
                                  void runAction(`lease:${session.sessionId}`, () => releaseLease(session.sessionId))
                                }
                              >
                                {t("project.workspace.handBack")}
                              </Button>
                            </>
                          ) : (
                            <Button variant="ghost" size="sm" onClick={() => onTakeOver(session.sessionId)}>
                              {t("project.workspace.takeOver")}
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </>
        )}

        {activeTab === "activity" && (
          <section className="px-4 py-3" data-testid="project-activity-panel">
            {activity.length === 0 ? (
              <p className="text-xs" style={{ color: "var(--muted)" }}>
                {t("project.workspace.noActivity")}
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {[...activity].reverse().map((item) => (
                  <li
                    key={item.cursor}
                    className="rounded-lg px-2.5 py-2 text-xs"
                    style={{ border: "1px solid var(--border)" }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium truncate" style={{ color: "var(--text)" }}>
                        {item.type}
                      </span>
                      <span className="shrink-0 text-[10px]" style={{ color: "var(--muted)" }}>
                        {formatCompactTime(item.createdAt)}
                      </span>
                    </div>
                    {typeof item.payload?.summary === "string" && item.payload.summary.trim() !== "" && (
                      <p className="mt-1 line-clamp-3 whitespace-pre-wrap" style={{ color: "var(--muted)" }}>
                        {item.payload.summary}
                      </p>
                    )}
                    {item.sessionId && (
                      <button
                        type="button"
                        onClick={() => onOpenSession(item.sessionId!)}
                        className="mt-1 inline-flex items-center gap-1 hover:underline"
                        style={{ color: "var(--accent, var(--text))" }}
                      >
                        {t("project.workspace.openSession")} · {item.sessionId.slice(0, 8)}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {activeTab === "memory" && (
          <div data-testid="project-memory-panel">
            <section className="px-4 py-3" style={{ borderBottom: "1px solid var(--border)" }}>
              <h3 className="text-xs font-medium uppercase tracking-wide" style={{ color: "var(--muted)" }}>
                {t("project.workspace.decisions")}
              </h3>
              {decisions.length === 0 ? (
                <p className="mt-2 text-xs" style={{ color: "var(--muted)" }}>
                  {t("project.workspace.noDecisions")}
                </p>
              ) : (
                <ul className="mt-2 flex flex-col gap-2">
                  {decisions.map((decision) => {
                    const rowBusy = busyKey === `decision:${decision.key}`;
                    return (
                      <li
                        key={decision.key}
                        className="rounded-lg px-2.5 py-2 text-xs"
                        style={{ border: "1px solid var(--border)" }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium truncate" style={{ color: "var(--text)" }}>
                            {decision.key}
                          </span>
                          <span
                            className="shrink-0 rounded-full px-1.5 py-0.2 text-[10px]"
                            style={{
                              backgroundColor:
                                decision.status === "accepted"
                                  ? "var(--accent-soft, var(--surface-hover))"
                                  : "var(--surface-hover)",
                              color:
                                decision.status === "accepted"
                                  ? "var(--accent, var(--text))"
                                  : "var(--muted)",
                            }}
                          >
                            {decision.status}
                          </span>
                        </div>
                        <p className="mt-1 whitespace-pre-wrap" style={{ color: "var(--muted)" }}>
                          {decision.content}
                        </p>
                        {decision.status === "proposed" && (
                          <div className="mt-2 flex items-center gap-1.5">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={rowBusy}
                              onClick={() =>
                                void runAction(`decision:${decision.key}`, () =>
                                  updateDecision({
                                    key: decision.key,
                                    content: decision.content,
                                    status: "accepted",
                                    expectedRevision: decision.revision,
                                  }),
                                )
                              }
                            >
                              {t("project.workspace.approve")}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={rowBusy}
                              onClick={() =>
                                void runAction(`decision:${decision.key}`, () =>
                                  updateDecision({
                                    key: decision.key,
                                    content: decision.content,
                                    status: "superseded",
                                    expectedRevision: decision.revision,
                                  }),
                                )
                              }
                            >
                              {t("project.workspace.supersede")}
                            </Button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="px-4 py-3">
              <h3 className="text-xs font-medium uppercase tracking-wide" style={{ color: "var(--muted)" }}>
                {t("project.workspace.memories")}
              </h3>
              {memories.length === 0 ? (
                <p className="mt-2 text-xs" style={{ color: "var(--muted)" }}>
                  {t("project.workspace.noMemories")}
                </p>
              ) : (
                <ul className="mt-2 flex flex-col gap-2">
                  {memories.map((memory) => {
                    const rowBusy = busyKey === `memory:${memory.key}`;
                    return (
                      <li
                        key={memory.key}
                        className="rounded-lg px-2.5 py-2 text-xs"
                        style={{ border: "1px solid var(--border)" }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium truncate" style={{ color: "var(--text)" }}>
                            {memory.key}
                          </span>
                          <span
                            className="shrink-0 rounded-full px-1.5 py-0.2 text-[10px]"
                            style={{
                              backgroundColor:
                                memory.status === "active"
                                  ? "var(--accent-soft, var(--surface-hover))"
                                  : "var(--surface-hover)",
                              color:
                                memory.status === "active"
                                  ? "var(--accent, var(--text))"
                                  : "var(--muted)",
                            }}
                          >
                            {memory.status}
                          </span>
                        </div>
                        <p className="mt-1 whitespace-pre-wrap" style={{ color: "var(--muted)" }}>
                          {memory.content}
                        </p>
                        {(memory.status === "candidate" || memory.status === "active") && (
                          <div className="mt-2 flex items-center gap-1.5">
                            {memory.status === "candidate" && (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={rowBusy}
                                onClick={() =>
                                  void runAction(`memory:${memory.key}`, () =>
                                    updateMemory({
                                      key: memory.key,
                                      content: memory.content,
                                      status: "active",
                                      expectedRevision: memory.revision,
                                    }),
                                  )
                                }
                              >
                                {t("project.workspace.activate")}
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={rowBusy}
                              onClick={() =>
                                void runAction(`memory:${memory.key}`, () =>
                                  updateMemory({
                                    key: memory.key,
                                    content: memory.content,
                                    status: "retired",
                                    expectedRevision: memory.revision,
                                  }),
                                )
                              }
                            >
                              {t("project.workspace.retire")}
                            </Button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        )}
      </div>
    </aside>
  );
}
