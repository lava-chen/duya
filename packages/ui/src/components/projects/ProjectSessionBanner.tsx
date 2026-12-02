"use client";

import React, { useCallback, useEffect, useMemo } from "react";
import { ArrowLeftIcon, HandIcon } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { useProjectWorkspaceStore, isLocalUserLease } from "@/stores/project-workspace-store";
import { useConversationStore } from "@/stores/conversation-store";
import { useTranslation } from "@/hooks/useTranslation";

/**
 * ProjectSessionBanner — the strip above a working session opened from a
 * project.
 *
 * Read-only by default: opening a working session shows its transcript without
 * taking it from the Coordinator. Taking over acquires a real Host control
 * lease and renews it periodically while active so the 5-minute TTL does not
 * silently lapse mid-collaboration.
 */
const LEASE_RENEW_INTERVAL_MS = 2 * 60_000;

export function ProjectSessionBanner({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const snapshot = useProjectWorkspaceStore((s) => s.snapshot);
  const leases = useProjectWorkspaceStore((s) => s.leases);
  const readLease = useProjectWorkspaceStore((s) => s.readLease);
  const acquireLease = useProjectWorkspaceStore((s) => s.acquireLease);
  const renewLease = useProjectWorkspaceStore((s) => s.renewLease);
  const releaseLease = useProjectWorkspaceStore((s) => s.releaseLease);
  const setActiveThread = useConversationStore((s) => s.setActiveThread);
  const setCurrentView = useConversationStore((s) => s.setCurrentView);

  const isProjectSession = useMemo(
    () => (snapshot?.workSessions ?? []).some((s) => s.sessionId === sessionId),
    [snapshot, sessionId],
  );
  const coordinatorSessionId = snapshot?.coordinatorSessionId ?? null;
  const lease = leases[sessionId];
  const holding = isLocalUserLease(lease);
  const heldByOther = lease != null && !holding;

  // Read live lease from Host on mount and whenever Main broadcasts a change.
  useEffect(() => {
    if (!isProjectSession) return;
    void readLease(sessionId);
    const unsub = window.electronAPI?.projectWorkspace?.onStateChanged?.((event) => {
      if (!event.sessionId || event.sessionId === sessionId) {
        void readLease(sessionId);
      }
    });
    return () => {
      unsub?.();
    };
  }, [isProjectSession, readLease, sessionId]);

  // Keep a held local user lease alive before its 5-minute Host TTL expires.
  useEffect(() => {
    if (!isProjectSession || !holding) return;
    const timer = window.setInterval(() => {
      void renewLease(sessionId);
    }, LEASE_RENEW_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isProjectSession, holding, renewLease, sessionId]);

  const handleTakeOver = useCallback(async () => {
    await acquireLease(sessionId);
  }, [acquireLease, sessionId]);

  const handleHandBack = useCallback(async () => {
    await releaseLease(sessionId);
  }, [releaseLease, sessionId]);

  const handleBackToProject = useCallback(async () => {
    if (coordinatorSessionId) {
      await setActiveThread(coordinatorSessionId);
    }
    setCurrentView("project");
  }, [coordinatorSessionId, setActiveThread, setCurrentView]);

  if (!isProjectSession) return null;

  return (
    <div
      data-testid="project-session-banner"
      className="mx-4 mt-2 flex items-center gap-3 rounded-lg border px-3 py-2 text-sm"
      style={{
        backgroundColor: holding ? "var(--accent-soft, var(--surface-hover))" : "var(--surface)",
        borderColor: "var(--border)",
        color: "var(--text)",
      }}
    >
      <span className="min-w-0 flex-1">
        {holding
          ? t("project.workspace.holdingHint")
          : heldByOther
            ? t("project.workspace.heldByOther")
            : t("project.workspace.readOnlyHint")}
      </span>
      {holding ? (
        <Button variant="ghost" size="sm" onClick={() => void handleHandBack()}>
          {t("project.workspace.handBack")}
        </Button>
      ) : (
        <Button variant="ghost" size="sm" onClick={() => void handleTakeOver()}>
          <HandIcon size={12} />
          {t("project.workspace.takeOver")}
        </Button>
      )}
      <Button variant="ghost" size="sm" onClick={() => void handleBackToProject()}>
        <ArrowLeftIcon size={12} />
        {t("project.workspace.backToProject")}
      </Button>
    </div>
  );
}
