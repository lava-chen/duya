"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ArrowClockwiseIcon, SidebarRightIcon, XIcon } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { BotDirectChatView } from "@/components/chat/BotDirectChatView";
import { composeReplyContent } from "@/components/chat/bot/reply";
import { ProjectWorkPanel } from "@/components/projects/ProjectWorkPanel";
import { useProjectWorkspaceStore } from "@/stores/project-workspace-store";
import { useConversationStore } from "@/stores/conversation-store";
import { useTranslation } from "@/hooks/useTranslation";
import type { Message } from "@/types";
import type { FileAttachment } from "@/types/message";
import type { PermissionRequestEvent } from "@/types/stream";

/**
 * ProjectWorkspaceView — the Project-first surface.
 *
 * Single clean header above the coordinator conversation, paired with the
 * collapsible ProjectWorkPanel (Work / Activity / Memory & Decisions) beside it.
 * Real-time project state pushes keep tasks, working sessions, leases and
 * continuity in sync automatically without manual refreshes.
 */

export interface ProjectCoordinatorChatProps {
  sessionId: string;
  messages: Message[];
  onSendMessage: (
    content: string,
    model?: string,
    files?: FileAttachment[],
    agentProfileId?: string | null,
    outputStyleConfig?: { name: string; prompt: string; keepCodingInstructions?: boolean } | null,
    mode?: string,
    effort?: string,
    displayContent?: string,
    queuedMailboxId?: string,
    permissionMode?: "ask" | "auto" | "bypass",
  ) => void;
  onInterrupt?: () => void;
  isStreaming?: boolean;
  isFinalizing?: boolean;
  hostRunActive?: boolean;
  hostSendError?: string | null;
  hostPermission?: PermissionRequestEvent | null;
  onHostPermissionResponse?: (decision: "allow" | "allow_session" | "deny") => void;
  allowPermissionModeChange?: boolean;
  hasQueuedMessages?: boolean;
  onLivePermissionChange?: (mode: "ask" | "auto" | "bypass") => void;
}

export interface ProjectWorkspaceViewProps {
  /** The chat wiring for the coordinator conversation. */
  chat: ProjectCoordinatorChatProps;
}

export function ProjectWorkspaceView({ chat }: ProjectWorkspaceViewProps) {
  const { t } = useTranslation();
  const snapshot = useProjectWorkspaceStore((s) => s.snapshot);
  const loading = useProjectWorkspaceStore((s) => s.loading);
  const error = useProjectWorkspaceStore((s) => s.error);
  const clearError = useProjectWorkspaceStore((s) => s.clearError);
  const refresh = useProjectWorkspaceStore((s) => s.refresh);
  const acquireLease = useProjectWorkspaceStore((s) => s.acquireLease);
  const setActiveThread = useConversationStore((s) => s.setActiveThread);
  const setCurrentView = useConversationStore((s) => s.setCurrentView);
  const [panelOpen, setPanelOpen] = useState(true);

  // Keep the project's live session states fresh while the view is open.
  useEffect(() => {
    const sessionIds = (useProjectWorkspaceStore.getState().snapshot?.workSessions ?? []).map((s) => s.sessionId);
    if (sessionIds.length === 0) return;
    const timer = window.setInterval(() => {
      void useProjectWorkspaceStore.getState().refreshSessionStatuses(sessionIds);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [snapshot?.observedAt]);

  // Subscribe to real-time project state pushes from Main (coordinator spawns,
  // work run settlement, acceptance/decision/memory writes, lease changes).
  useEffect(() => {
    const projectId = snapshot?.project.project_id;
    if (!projectId) return;
    const unsub = window.electronAPI?.projectWorkspace?.onStateChanged?.((event) => {
      if (event.projectId === projectId) {
        void useProjectWorkspaceStore.getState().refresh();
      }
    });
    return () => {
      unsub?.();
    };
  }, [snapshot?.project.project_id]);

  const handleTakeOver = useCallback(
    async (sessionId: string) => {
      const taken = await acquireLease(sessionId);
      if (!taken) return;
      await setActiveThread(sessionId);
      setCurrentView("chat");
    },
    [acquireLease, setActiveThread, setCurrentView],
  );

  const handleOpenSession = useCallback(
    async (sessionId: string) => {
      await setActiveThread(sessionId);
      setCurrentView("chat");
    },
    [setActiveThread, setCurrentView],
  );

  return (
    <div className="flex h-full min-h-0 w-full" data-testid="project-workspace-view">
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="flex items-center gap-3 px-4 py-2"
          style={{ borderBottom: "1px solid var(--border)" }}
        >
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium" style={{ color: "var(--text)" }}>
              {snapshot?.project.name || t("project.workspace.coordinator")}
            </div>
            {snapshot?.project.canonical_root && (
              <div className="truncate text-xs" style={{ color: "var(--muted)" }} title={snapshot.project.canonical_root}>
                {snapshot.project.canonical_root}
              </div>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <Button variant="ghost" size="sm" onClick={() => void refresh()} disabled={loading}>
              <ArrowClockwiseIcon size={14} />
              {t("project.workspace.refresh")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label={t("project.workspace.togglePanel")}
              title={t("project.workspace.togglePanel")}
              aria-pressed={panelOpen}
              onClick={() => setPanelOpen((prev) => !prev)}
            >
              <SidebarRightIcon size={15} />
            </Button>
          </div>
        </header>

        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 px-4 py-2 text-sm"
            style={{ backgroundColor: "var(--error-soft)", color: "var(--error)" }}
          >
            <span className="min-w-0 flex-1">{error}</span>
            <button
              type="button"
              onClick={clearError}
              aria-label={t("common.close")}
              className="shrink-0 rounded p-0.5 opacity-80 hover:opacity-100"
              style={{ color: "inherit" }}
            >
              <XIcon size={14} />
            </button>
          </div>
        )}

        <div className="min-h-0 flex-1">
          <BotDirectChatView
            key={chat.sessionId}
            sessionId={chat.sessionId}
            coordinatorName={snapshot?.project.name || t("project.workspace.coordinator")}
            hideHeader
            messages={chat.messages}
            hostSendError={chat.hostSendError}
            hostPermission={chat.hostPermission}
            onHostPermissionResponse={chat.onHostPermissionResponse}
            onSend={(payload) =>
              chat.onSendMessage(
                composeReplyContent(payload.text, payload.replyTo),
                payload.model,
                payload.files,
                "project-coordinator",
                undefined,
                payload.mode,
                payload.reasoning,
                payload.replyTo ? payload.text : undefined,
              )
            }
            onStop={() => chat.onInterrupt?.()}
            isStreaming={Boolean(chat.isStreaming || chat.hostRunActive)}
            isFinalizing={Boolean(chat.isFinalizing)}
          />
        </div>
      </div>

      {panelOpen && (
        <ProjectWorkPanel onOpenSession={handleOpenSession} onTakeOver={handleTakeOver} />
      )}
    </div>
  );
}
