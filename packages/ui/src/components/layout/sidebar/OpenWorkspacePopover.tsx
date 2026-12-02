"use client";

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { toast } from "@/components/ui/toast";
import { useTranslation } from "@/hooks/useTranslation";
import { usePopoverPlacement } from "@/components/ui/usePopoverPlacement";
import {
  CheckIcon,
  FolderIcon,
  FolderPlusIcon,
  LaptopIcon,
  PlusIcon,
  TerminalIcon,
  SearchIcon,
  CaretRightIcon,
  XIcon,
} from "@/components/icons";

export interface WorkspaceProjectOption {
  id: string;
  name: string;
  path: string;
}

export interface OpenWorkspacePopoverProps {
  projects: WorkspaceProjectOption[];
  onSelectProject: (project: WorkspaceProjectOption) => void;
  onOpenExistingFolder: () => void;
  onNewFolder: () => void;
  /** Optional currently selected project path to show a checkmark. */
  selectedProjectPath?: string | null;
  /** Optional "Start from scratch" (no-project) entry at the top of Recents. */
  onStartFromScratch?: () => void;
  /** Optional custom trigger renderer (reuses the full workspace popover menu). */
  renderTrigger?: (props: {
    ref: React.RefObject<HTMLButtonElement | null>;
    open: boolean;
    toggle: () => void;
  }) => React.ReactNode;
}

const SSH_HOSTS_STORAGE_KEY = "duya.sidebar.sshHosts.v1";

function loadSavedSshHosts(): string[] {
  try {
    const raw = localStorage.getItem(SSH_HOSTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function formatShortPath(rawPath: string): string {
  return rawPath
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/, "~");
}

function saveSshHosts(hosts: string[]): void {
  try {
    localStorage.setItem(SSH_HOSTS_STORAGE_KEY, JSON.stringify(hosts));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function OpenWorkspacePopover({
  projects,
  onSelectProject,
  onOpenExistingFolder,
  onNewFolder,
  selectedProjectPath,
  onStartFromScratch,
  renderTrigger,
}: OpenWorkspacePopoverProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [localQuery, setLocalQuery] = useState("");
  const [sshQuery, setSshQuery] = useState("");
  const [activeSubmenu, setActiveSubmenu] = useState<"local" | "ssh" | "existing" | null>(null);
  const [sshHosts, setSshHosts] = useState<string[]>(() => loadSavedSshHosts());
  const [addingSsh, setAddingSsh] = useState(false);
  const [newSshTarget, setNewSshTarget] = useState("");

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuElRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [menuPos, setMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const localPlacement = usePopoverPlacement<HTMLDivElement>({
    placement: "right-start",
    offsetPx: 3,
  });
  const sshPlacement = usePopoverPlacement<HTMLDivElement>({
    placement: "right-start",
    offsetPx: 3,
  });
  const existingPlacement = usePopoverPlacement<HTMLDivElement>({
    placement: "right-start",
    offsetPx: 3,
  });

  const cancelSubmenuClose = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleSubmenuClose = useCallback(() => {
    cancelSubmenuClose();
    closeTimerRef.current = setTimeout(() => {
      setActiveSubmenu(null);
      setAddingSsh(false);
    }, 160);
  }, [cancelSubmenuClose]);

  const closeAll = useCallback(() => {
    cancelSubmenuClose();
    setOpen(false);
    setActiveSubmenu(null);
    setAddingSsh(false);
    setQuery("");
    setLocalQuery("");
    setSshQuery("");
  }, [cancelSubmenuClose]);

  useEffect(() => {
    return () => cancelSubmenuClose();
  }, [cancelSubmenuClose]);

  useEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const menuWidth = 252;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 12));
    const top = Math.min(rect.bottom + 6, window.innerHeight - 280);
    setMenuPos({ top, left });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target) ||
        submenuElRef.current?.contains(target)
      ) {
        return;
      }
      closeAll();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeAll();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, closeAll]);

  const filteredRecents = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? projects.filter(
          (p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q),
        )
      : projects;
    return list.slice(0, 5);
  }, [projects, query]);

  const filteredLocalProjects = useMemo(() => {
    const q = localQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q),
    );
  }, [projects, localQuery]);

  const filteredSshHosts = useMemo(() => {
    const q = (sshQuery || query).trim().toLowerCase();
    if (!q) return sshHosts;
    return sshHosts.filter((host) => host.toLowerCase().includes(q));
  }, [sshHosts, sshQuery, query]);

  const handleAddSshHost = useCallback(() => {
    const trimmed = newSshTarget.trim();
    if (!trimmed) return;
    const next = [trimmed, ...sshHosts.filter((h) => h !== trimmed)];
    setSshHosts(next);
    saveSshHosts(next);
    setNewSshTarget("");
    setAddingSsh(false);
    toast.success(t("sidebar.workspace.sshConnectHint", { target: trimmed }));
  }, [newSshTarget, sshHosts, t]);

  const handleRemoveSshHost = useCallback(
    (target: string) => {
      const next = sshHosts.filter((h) => h !== target);
      setSshHosts(next);
      saveSshHosts(next);
    },
    [sshHosts],
  );

  const handleSelectSshHost = useCallback(
    (target: string) => {
      toast.success(t("sidebar.workspace.sshUnsupported", { target }));
      closeAll();
    },
    [closeAll, t],
  );

  const showStartFromScratch = Boolean(
    onStartFromScratch &&
      (!query.trim() || t("chat.startFromScratch").toLowerCase().includes(query.trim().toLowerCase())),
  );

  return (
    <>
      {renderTrigger ? (
        renderTrigger({
          ref: triggerRef,
          open,
          toggle: () => setOpen((prev) => !prev),
        })
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className={`sidebar-section-action${open ? " active" : ""}`}
          onClick={() => setOpen((prev) => !prev)}
          title={t("sidebar.workspace.title")}
          aria-label={t("sidebar.workspace.title")}
          aria-expanded={open}
        >
          <FolderPlusIcon size={14} />
        </button>
      )}

      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="sidebar-project-menu workspace-popover-menu"
            style={{
              position: "fixed",
              top: menuPos.top,
              left: menuPos.left,
              zIndex: 1000,
              width: 252,
            }}
            role="menu"
            aria-label={t("sidebar.workspace.title")}
          >
            <div className="workspace-popover-search">
              <SearchIcon size={13} className="workspace-popover-search-icon" />
              <input
                type="text"
                className="workspace-popover-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("sidebar.workspace.searchPlaceholder")}
                autoFocus
              />
            </div>

            {(showStartFromScratch || filteredRecents.length > 0) && (
              <>
                <div className="sidebar-project-menu-divider" />
                <span className="sidebar-project-menu-section-title">
                  {t("sidebar.workspace.recents")}
                </span>
                {showStartFromScratch && onStartFromScratch && (
                  <button
                    type="button"
                    className="sidebar-project-menu-item"
                    onClick={() => {
                      onStartFromScratch();
                      closeAll();
                    }}
                  >
                    <span className="sidebar-project-menu-item-icon">
                      <PlusIcon size={14} />
                    </span>
                    <span className="sidebar-project-menu-item-label">
                      {t("chat.startFromScratch")}
                    </span>
                    {!selectedProjectPath && (
                      <CheckIcon size={12} style={{ marginLeft: "auto", flexShrink: 0, opacity: 0.7 }} />
                    )}
                  </button>
                )}
                {filteredRecents.map((project) => (
                  <button
                    key={project.id}
                    type="button"
                    className="sidebar-project-menu-item"
                    onClick={() => {
                      onSelectProject(project);
                      closeAll();
                    }}
                  >
                    <span className="sidebar-project-menu-item-icon">
                      <FolderIcon size={14} />
                    </span>
                    <span className="sidebar-project-menu-item-label">{project.name}</span>
                    {selectedProjectPath === project.path && (
                      <CheckIcon size={12} style={{ marginLeft: "auto", flexShrink: 0, opacity: 0.7 }} />
                    )}
                  </button>
                ))}
              </>
            )}

            <div className="sidebar-project-menu-divider" />
            <span className="sidebar-project-menu-section-title">
              {t("sidebar.workspace.section")}
            </span>

            <div
              ref={localPlacement.ref}
              className={`sidebar-project-menu-item has-submenu${activeSubmenu === "local" ? " is-open" : ""}`}
              onMouseEnter={() => {
                cancelSubmenuClose();
                setActiveSubmenu("local");
              }}
              onMouseLeave={scheduleSubmenuClose}
              onClick={() => {
                cancelSubmenuClose();
                setActiveSubmenu((prev) => (prev === "local" ? null : "local"));
              }}
            >
              <span className="sidebar-project-menu-item-icon">
                <LaptopIcon size={14} />
              </span>
              <span>{t("sidebar.workspace.thisComputer")}</span>
              <CaretRightIcon
                size={12}
                style={{ marginLeft: "auto", flexShrink: 0, opacity: 0.65 }}
              />
              {activeSubmenu === "local" &&
                createPortal(
                  <div
                    ref={(el) => {
                      localPlacement.popoverRef(el);
                      submenuElRef.current = el;
                    }}
                    className="sidebar-project-submenu workspace-popover-submenu"
                    style={{
                      ...localPlacement.style,
                      marginTop: -6,
                      width: 244,
                    }}
                    onMouseEnter={cancelSubmenuClose}
                    onMouseLeave={scheduleSubmenuClose}
                    role="menu"
                    aria-label={t("sidebar.workspace.thisComputer")}
                  >
                    <div className="workspace-popover-search">
                      <SearchIcon size={13} className="workspace-popover-search-icon" />
                      <input
                        type="text"
                        className="workspace-popover-search-input"
                        value={localQuery}
                        onChange={(e) => setLocalQuery(e.target.value)}
                        placeholder={t("sidebar.workspace.searchThisComputer")}
                      />
                    </div>
                    <div className="sidebar-project-menu-divider" />
                    <div className="workspace-popover-list">
                      {filteredLocalProjects.length === 0 ? (
                        <div className="workspace-popover-empty">
                          {t("sidebar.workspace.noProjects")}
                        </div>
                      ) : (
                        filteredLocalProjects.map((project) => (
                          <button
                            key={project.id}
                            type="button"
                            className="sidebar-project-menu-item"
                            title={project.path}
                            onClick={() => {
                              onSelectProject(project);
                              closeAll();
                            }}
                          >
                            <span className="sidebar-project-menu-item-icon">
                              <FolderIcon size={14} />
                            </span>
                            <span className="sidebar-project-menu-item-label">
                              {formatShortPath(project.path)}
                            </span>
                            {selectedProjectPath === project.path && (
                              <CheckIcon size={12} style={{ marginLeft: "auto", flexShrink: 0, opacity: 0.7 }} />
                            )}
                          </button>
                        ))
                      )}
                    </div>
                    <div className="sidebar-project-menu-divider" />
                    <button
                      type="button"
                      className="sidebar-project-menu-item"
                      onClick={() => {
                        closeAll();
                        onOpenExistingFolder();
                      }}
                    >
                      <span className="sidebar-project-menu-item-icon">
                        <FolderIcon size={14} />
                      </span>
                      <span>{t("sidebar.workspace.openFolder")}</span>
                    </button>
                  </div>,
                  document.body,
                )}
            </div>

            <div
              ref={sshPlacement.ref}
              className={`sidebar-project-menu-item has-submenu${activeSubmenu === "ssh" ? " is-open" : ""}`}
              onMouseEnter={() => {
                cancelSubmenuClose();
                setActiveSubmenu("ssh");
              }}
              onMouseLeave={scheduleSubmenuClose}
              onClick={() => {
                cancelSubmenuClose();
                setActiveSubmenu((prev) => (prev === "ssh" ? null : "ssh"));
              }}
            >
              <span className="sidebar-project-menu-item-icon">
                <TerminalIcon size={14} />
              </span>
              <span>{t("sidebar.workspace.remoteSsh")}</span>
              <CaretRightIcon
                size={12}
                style={{ marginLeft: "auto", flexShrink: 0, opacity: 0.65 }}
              />
              {activeSubmenu === "ssh" &&
                createPortal(
                  <div
                    ref={(el) => {
                      sshPlacement.popoverRef(el);
                      submenuElRef.current = el;
                    }}
                    className="sidebar-project-submenu workspace-popover-submenu"
                    style={{
                      ...sshPlacement.style,
                      marginTop: -6,
                      width: 244,
                    }}
                    onMouseEnter={cancelSubmenuClose}
                    onMouseLeave={scheduleSubmenuClose}
                    role="menu"
                    aria-label={t("sidebar.workspace.remoteSsh")}
                  >
                    <div className="workspace-popover-search">
                      <SearchIcon size={13} className="workspace-popover-search-icon" />
                      <input
                        type="text"
                        className="workspace-popover-search-input"
                        value={sshQuery}
                        onChange={(e) => setSshQuery(e.target.value)}
                        placeholder={t("sidebar.workspace.searchRemoteSsh")}
                      />
                    </div>
                    <div className="sidebar-project-menu-divider" />
                    <div className="workspace-popover-list">
                      {filteredSshHosts.length === 0 ? (
                        <div className="workspace-popover-empty">
                          {t("sidebar.workspace.noSshHosts")}
                        </div>
                      ) : (
                        filteredSshHosts.map((host) => (
                          <div key={host} className="workspace-popover-ssh-row">
                            <button
                              type="button"
                              className="sidebar-project-menu-item"
                              onClick={() => handleSelectSshHost(host)}
                            >
                              <span className="sidebar-project-menu-item-icon">
                                <TerminalIcon size={14} />
                              </span>
                              <span className="sidebar-project-menu-item-label">{host}</span>
                            </button>
                            <button
                              type="button"
                              className="workspace-popover-ssh-remove"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleRemoveSshHost(host);
                              }}
                              aria-label={t("common.delete")}
                            >
                              <XIcon size={12} />
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                    <div className="sidebar-project-menu-divider" />
                    {addingSsh ? (
                      <form
                        className="workspace-popover-ssh-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleAddSshHost();
                        }}
                      >
                        <input
                          type="text"
                          className="workspace-popover-ssh-input"
                          value={newSshTarget}
                          onChange={(e) => setNewSshTarget(e.target.value)}
                          placeholder={t("sidebar.workspace.sshPlaceholder")}
                          autoFocus
                        />
                      </form>
                    ) : (
                      <button
                        type="button"
                        className="sidebar-project-menu-item"
                        onClick={() => setAddingSsh(true)}
                      >
                        <span className="sidebar-project-menu-item-icon">
                          <TerminalIcon size={14} />
                        </span>
                        <span>{t("sidebar.workspace.addSshHost")}</span>
                      </button>
                    )}
                  </div>,
                  document.body,
                )}
            </div>

            <div className="sidebar-project-menu-divider" />

            <div
              ref={existingPlacement.ref}
              className={`sidebar-project-menu-item has-submenu${activeSubmenu === "existing" ? " is-open" : ""}`}
              onMouseEnter={() => {
                cancelSubmenuClose();
                setActiveSubmenu("existing");
              }}
              onMouseLeave={scheduleSubmenuClose}
              onClick={() => {
                cancelSubmenuClose();
                setActiveSubmenu((prev) => (prev === "existing" ? null : "existing"));
              }}
            >
              <span className="sidebar-project-menu-item-icon">
                <FolderIcon size={14} />
              </span>
              <span>{t("sidebar.workspace.useExisting")}</span>
              <CaretRightIcon
                size={12}
                style={{ marginLeft: "auto", flexShrink: 0, opacity: 0.65 }}
              />
              {activeSubmenu === "existing" &&
                createPortal(
                  <div
                    ref={(el) => {
                      existingPlacement.popoverRef(el);
                      submenuElRef.current = el;
                    }}
                    className="sidebar-project-submenu workspace-popover-submenu"
                    style={{
                      ...existingPlacement.style,
                      marginTop: -6,
                      width: 220,
                    }}
                    onMouseEnter={cancelSubmenuClose}
                    onMouseLeave={scheduleSubmenuClose}
                    role="menu"
                    aria-label={t("sidebar.workspace.useExisting")}
                  >
                    <button
                      type="button"
                      className="sidebar-project-menu-item"
                      onClick={() => {
                        closeAll();
                        onOpenExistingFolder();
                      }}
                    >
                      <span className="sidebar-project-menu-item-icon">
                        <FolderIcon size={14} />
                      </span>
                      <span>{t("sidebar.workspace.openFolder")}</span>
                    </button>
                    <button
                      type="button"
                      className="sidebar-project-menu-item"
                      onClick={() => {
                        closeAll();
                        onNewFolder();
                      }}
                    >
                      <span className="sidebar-project-menu-item-icon">
                        <FolderPlusIcon size={14} />
                      </span>
                      <span>{t("sidebar.workspace.newFolder")}</span>
                    </button>
                    <button
                      type="button"
                      className="sidebar-project-menu-item"
                      onClick={() => {
                        cancelSubmenuClose();
                        setActiveSubmenu("ssh");
                        setAddingSsh(true);
                      }}
                    >
                      <span className="sidebar-project-menu-item-icon">
                        <TerminalIcon size={14} />
                      </span>
                      <span>{t("sidebar.workspace.connectViaSsh")}</span>
                    </button>
                  </div>,
                  document.body,
                )}
            </div>

            {!renderTrigger && (
              <button
                type="button"
                className="sidebar-project-menu-item"
                onClick={() => {
                  closeAll();
                  onNewFolder();
                }}
              >
                <span className="sidebar-project-menu-item-icon">
                  <FolderPlusIcon size={14} />
                </span>
                <span>{t("sidebar.workspace.newFolder")}</span>
              </button>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
