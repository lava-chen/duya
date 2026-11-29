"use client";

import { useState, useCallback } from "react";
import { useTranslation } from "@/hooks/useTranslation";
import { useConversationStore } from "@/stores/conversation-store";
import { useProjectsStore } from "@/stores/projects-store";
import { useSessionSeenStore } from "@/stores/session-seen-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import {
  archiveAllSessionsIPC,
  deleteAllSessionsIPC,
  importRolloutFileIPC,
  resetLocalSessionDataIPC,
} from "@/lib/ipc-client";
import { restoreAllArchivedSessions } from "@/lib/project-actions";
import {
  SettingsSection,
  SettingsCard,
  SettingsRow,
} from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { toast } from "@/components/ui/toast";
import { ImportFlow } from "@/components/import/ImportFlow";
import {
  ArchiveIcon,
  TrashIcon,
  DownloadIcon,
  FolderOpenIcon,
  XIcon,
  CaretRightIcon,
  CaretDownIcon,
} from "@/components/icons";

type ConfirmKind = "archiveAll" | "deleteAll" | "resetLocal" | null;

export function DataControlsSection() {
  const { t } = useTranslation();
  const threads = useConversationStore((s) => s.threads);
  const archivedThreads = useConversationStore((s) => s.archivedThreads);
  const loadFromDatabase = useConversationStore((s) => s.loadFromDatabase);
  const loadArchivedThreads = useConversationStore((s) => s.loadArchivedThreads);
  const unarchiveThread = useConversationStore((s) => s.unarchiveThread);
  const deleteThread = useConversationStore((s) => s.deleteThread);
  const markAllSeen = useSessionSeenStore((s) => s.markAllSeen);
  const resetFilters = useSidebarViewStore((s) => s.resetFilters);

  const [showArchivedList, setShowArchivedList] = useState(false);
  const [showImportFlow, setShowImportFlow] = useState(false);
  const [confirmKind, setConfirmKind] = useState<ConfirmKind>(null);
  const [busy, setBusy] = useState(false);

  const reloadAll = useCallback(async () => {
    await Promise.all([loadFromDatabase(), loadArchivedThreads()]);
  }, [loadFromDatabase, loadArchivedThreads]);

  const handleConfirmAction = useCallback(async () => {
    if (!confirmKind) return;
    setBusy(true);
    try {
      if (confirmKind === "archiveAll") {
        const res = await archiveAllSessionsIPC();
        useConversationStore.setState({
          threads: [],
          activeThreadId: null,
          lastSyncAt: 0,
        });
        await reloadAll();
        toast.success(t("settings.data.archiveAllDone", { archived: res.archived }));
      } else if (confirmKind === "deleteAll") {
        const res = await deleteAllSessionsIPC({ includeArchived: true });
        markAllSeen();
        useConversationStore.setState({
          threads: [],
          archivedThreads: [],
          messages: {},
          activeThreadId: null,
          projects: [],
          lastSyncAt: 0,
        });
        await reloadAll();
        toast.success(t("settings.data.deleteAllDone", { count: res.deleted }));
      } else if (confirmKind === "resetLocal") {
        const res = await resetLocalSessionDataIPC();
        // Ensure registered project entities and recent folders are also cleared
        // via project IPC (covers both current and pre-restart main process builds).
        const projectsApi = window.electronAPI?.projects;
        if (projectsApi?.list && projectsApi?.delete) {
          try {
            const listed = await projectsApi.list();
            if (listed.success && listed.projects.length > 0) {
              await Promise.all(
                listed.projects.map((project) => projectsApi.delete(project.project_id)),
              );
            }
          } catch {
            // Best-effort cleanup of project entities.
          }
        }
        if (projectsApi?.getRecentFolders && projectsApi?.removeRecentFolder) {
          try {
            const recent = await projectsApi.getRecentFolders();
            if (recent.length > 0) {
              await Promise.all(
                recent.map((folder) => projectsApi.removeRecentFolder(folder)),
              );
            }
          } catch {
            // Best-effort cleanup of recent folders.
          }
        }
        markAllSeen();
        resetFilters();
        useConversationStore.setState({
          threads: [],
          archivedThreads: [],
          messages: {},
          activeThreadId: null,
          projects: [],
          lastSyncAt: 0,
        });
        useProjectsStore.getState().invalidate();
        try {
          localStorage.removeItem("sidebar.sessionUnreadAt");
          localStorage.removeItem("sidebar.viewPreferences.v1");
        } catch {
          // Ignore storage errors in restricted environments.
        }
        await Promise.all([reloadAll(), useProjectsStore.getState().loadProjects()]);
        toast.success(t("settings.data.resetLocalDone", { sessions: res.sessionsDeleted }));
      }
      setConfirmKind(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [confirmKind, markAllSeen, reloadAll, resetFilters, t]);

  const handleRestoreAllArchived = useCallback(async () => {
    setBusy(true);
    try {
      const count = await restoreAllArchivedSessions();
      await reloadAll();
      toast.success(t("thread.archiveRestoredToast", { count }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [reloadAll, t]);

  const handleImportRollout = useCallback(async () => {
    setBusy(true);
    try {
      const api = (window as unknown as {
        electronAPI?: {
          dialog?: {
            openFile?: (opts?: { title?: string }) => Promise<string | null>;
          };
        };
      }).electronAPI;
      const filePath = await api?.dialog?.openFile?.({
        title: t("settings.data.importRollout"),
      });
      if (!filePath) return;
      const result = await importRolloutFileIPC({
        sourcePath: filePath,
        mode: "restore",
      });
      await reloadAll();
      toast.success(t("settings.data.importRolloutDone", { lines: result.linesImported }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [reloadAll, t]);

  const confirmCopy = (() => {
    switch (confirmKind) {
      case "archiveAll":
        return {
          title: t("settings.data.archiveAll"),
          body: t("settings.data.archiveAllConfirm"),
          danger: false,
        };
      case "deleteAll":
        return {
          title: t("settings.data.deleteAll"),
          body: t("settings.data.deleteAllConfirm"),
          danger: true,
        };
      case "resetLocal":
        return {
          title: t("settings.data.resetLocalConfirmTitle"),
          body: t("settings.data.resetLocalConfirmDesc"),
          danger: true,
        };
      default:
        return null;
    }
  })();

  return (
    <div className="space-y-6">
      <SettingsSection
        title={t("settings.data.title")}
        description={t("settings.data.description")}
      >
        <SettingsCard>
          <SettingsRow
            label={t("settings.data.archivedSessions")}
            description={t("settings.data.archivedSessionsDesc")}
          >
            <span className="text-xs text-muted-foreground">
              {t("settings.data.archivedCount", { count: archivedThreads.length })}
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowArchivedList((prev) => !prev)}
            >
              {showArchivedList ? <CaretDownIcon size={13} /> : <CaretRightIcon size={13} />}
              <span>{t(showArchivedList ? "settings.data.collapse" : "settings.data.manage")}</span>
            </Button>
          </SettingsRow>

          {showArchivedList && (
            <div className="border-t border-border/60 py-3 space-y-2">
              {archivedThreads.length === 0 ? (
                <p className="text-xs text-muted-foreground py-2">
                  {t("settings.data.noArchived")}
                </p>
              ) : (
                <>
                  <div className="flex justify-end">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => void handleRestoreAllArchived()}
                    >
                      {t("settings.data.restoreAll")}
                    </Button>
                  </div>
                  <div className="max-h-60 overflow-y-auto divide-y divide-border/40 rounded-lg border border-border/60">
                    {archivedThreads.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-foreground">
                            {item.title || t("thread.newThread")}
                          </div>
                          {item.projectName && (
                            <div className="truncate text-xs text-muted-foreground">
                              {item.projectName}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => void unarchiveThread(item.id)}
                          >
                            {t("settings.data.restore")}
                          </Button>
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={busy}
                            onClick={() => void deleteThread(item.id)}
                          >
                            {t("settings.data.delete")}
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          <SettingsRow
            label={t("settings.data.archiveAll")}
            description={t("settings.data.archiveAllDesc")}
          >
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || threads.length === 0}
              onClick={() => setConfirmKind("archiveAll")}
            >
              <ArchiveIcon size={14} />
              <span>{t("settings.data.archiveAllBtn")}</span>
            </Button>
          </SettingsRow>

          <SettingsRow
            label={t("settings.data.deleteAll")}
            description={t("settings.data.deleteAllDesc")}
          >
            <Button
              variant="danger"
              size="sm"
              disabled={busy || (threads.length === 0 && archivedThreads.length === 0)}
              onClick={() => setConfirmKind("deleteAll")}
            >
              <TrashIcon size={14} />
              <span>{t("settings.data.deleteAllBtn")}</span>
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.data.importSection")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.data.importApps")}
            description={t("settings.data.importAppsDesc")}
          >
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => setShowImportFlow(true)}
            >
              <DownloadIcon size={14} />
              <span>{t("settings.data.importAppsBtn")}</span>
            </Button>
          </SettingsRow>

          <SettingsRow
            label={t("settings.data.importRollout")}
            description={t("settings.data.importRolloutDesc")}
          >
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void handleImportRollout()}
            >
              <FolderOpenIcon size={14} />
              <span>{t("settings.data.importRolloutBtn")}</span>
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.data.resetSection")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.data.resetLocal")}
            description={t("settings.data.resetLocalDesc")}
          >
            <Button
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() => setConfirmKind("resetLocal")}
            >
              <TrashIcon size={14} />
              <span>{t("settings.data.resetLocalBtn")}</span>
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      {confirmCopy && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-xs"
            onClick={() => !busy && setConfirmKind(null)}
          />
          <div className="relative z-10 w-full max-w-md mx-4 bg-[var(--command-menu-bg)] border border-border rounded-xl shadow-xl p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-base font-semibold text-foreground">{confirmCopy.title}</h3>
              <IconButton
                variant="ghost"
                size="sm"
                aria-label={t("common.close")}
                disabled={busy}
                onClick={() => setConfirmKind(null)}
              >
                <XIcon size={16} />
              </IconButton>
            </div>
            <p className="text-sm text-muted-foreground mb-5">{confirmCopy.body}</p>
            <div className="flex items-center justify-end gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setConfirmKind(null)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant={confirmCopy.danger ? "danger" : "primary"}
                size="sm"
                disabled={busy}
                onClick={() => void handleConfirmAction()}
              >
                {t("settings.data.confirmAction")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {showImportFlow && (
        <ImportFlow
          onComplete={() => {
            setShowImportFlow(false);
            void reloadAll();
          }}
          onClose={() => setShowImportFlow(false)}
        />
      )}
    </div>
  );
}
