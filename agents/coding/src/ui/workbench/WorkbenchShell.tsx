import { createPortal } from "react-dom";
import { IconButton, ListItemLabel, ListRow, Menu, MenuItem } from "@duya/ui/primitives";
import React, {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ErrorInfo,
  type ReactNode,
} from "react";
import type {
  UiExtensionCommand,
  UiPanelPageTab,
  UiShellRenderProps,
  UiWorkbenchContext,
} from "../extensions/types";
import { useUiLocale } from "./runtime/locale";
import styles from "./workbench-layout.module.css";
import { visibleSessionTitle } from "./session-title";
import { shellMessages } from "./messages";
import { SessionRail } from "./session-rail";
import { WorkbenchStore } from "./workbench-store";

class PanelCardErrorBoundary extends Component<
  { readonly title: string; readonly children: ReactNode },
  { readonly error: string | null }
> {
  state: { readonly error: string | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: string } {
    return { error: error.message };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {}

  render() {
    if (this.state.error) {
      return (
        <div className="rounded-lg border border-[var(--error)] bg-[var(--error-soft)] p-3 text-xs text-[var(--error)]">
          <div className="font-semibold">{this.props.title}</div>
          <div className="mt-1 font-mono">{this.state.error}</div>
        </div>
      );
    }
    return this.props.children;
  }
}

export interface WorkbenchShellProps extends UiShellRenderProps {
  readonly store?: WorkbenchStore;
}

/**
 * Pure extension-driven desktop workbench shell.
 *
 * Owns only chrome geometry (single-row header, collapsible sidebar, session
 * stage, workspace drawer, and command palette); all business panels, sidebar
 * sections, rail rows, and message renderers are contributed by extensions.
 */
export function WorkbenchShell(props: WorkbenchShellProps) {
  const {
    projection,
    sidebarHost,
    sessions = [],
    registry,
    theme,
    rawMode,
    markdown,
    onSelectSession,
    onCreateSession,
    onToggleRawMode,
    onChooseWorkspace,
    hostActions,
    store: externalStore,
  } = props;
  const locale = useUiLocale();
  const labels = shellMessages(locale);
  const titleActions = sidebarHost?.titleActionsMount;
  const hostedToolbar = Boolean(titleActions);
  const store = useMemo(() => externalStore ?? new WorkbenchStore(!hostedToolbar), [externalStore, hostedToolbar]);
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [branch, setBranch] = useState<string | null>(null);
  const [widePaneExpanded, setWidePaneExpanded] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (sidebarHost?.mount.closest("[hidden]")) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (store.getState().commandPaletteOpen) store.closeCommandPalette();
        else store.openCommandPalette();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [store, sidebarHost?.mount]);

  const workbenchCtx: UiWorkbenchContext = useMemo(
    () => ({
      theme,
      rawMode,
      activeActorId: projection?.actorId ?? null,
      activeProjection: projection,
      sessions,
      markdown,
      openPanel: (pageId, title, params) => {
        const page = registry.resolvePanelPage(pageId);
        store.openDrawer(pageId, title ?? page?.localizeTitle?.(locale) ?? page?.title ?? pageId, params);
        return pageId;
      },
      closePanel: () => store.closeDrawer(),
      selectSession: onSelectSession,
      createSession: onCreateSession,
      toggleRawMode: onToggleRawMode,
      chooseWorkspace: onChooseWorkspace,
    }),
    [
      theme,
      rawMode,
      projection,
      sessions,
      markdown,
      registry,
      store,
      onSelectSession,
      onCreateSession,
      onToggleRawMode,
      onChooseWorkspace,
      locale,
    ],
  );

  // Providers read the live context without re-running on every projection change.
  const ctxRef = useRef(workbenchCtx);
  ctxRef.current = workbenchCtx;
  const workspaceInfos = registry.getWorkspaceInfos();
  const session = sessions.find((item) => item.actorId === projection?.actorId);
  const selectRef = useRef(onSelectSession);
  selectRef.current = onSelectSession;
  const stepHistory = useCallback((direction: -1 | 1) => {
    const actorId = store.stepHistory(direction);
    if (actorId) void selectRef.current?.(actorId);
  }, [store]);
  const openSession = useCallback((id: string) => selectRef.current?.(id), []);
  const reportNavigation = sidebarHost?.reportNavigation;
  const canGoBack = store.canGoBack();
  const canGoForward = store.canGoForward();
  const workspace = session?.workspace;
  const workspaceName = workspace?.split(/[\\/]/).filter(Boolean).at(-1) || workspace || null;
  const title = props.newChat ? labels.newSession : visibleSessionTitle(session?.title, projection) || labels.codingSession;
  useEffect(() => () => reportNavigation?.(), [reportNavigation]);
  useEffect(() => {
    reportNavigation?.({ title, sessionId: projection?.actorId, openSession });
  }, [reportNavigation, title, projection?.actorId, openSession]);


  useEffect(() => {
    let cancelled = false;
    const resolve = async () => {
      for (const provider of workspaceInfos) {
        try {
          const info = await provider.info(ctxRef.current);
          if (cancelled) return;
          if (info?.branch) {
            setBranch(info.branch);
            return;
          }
        } catch {
          // A failing metadata provider must never break the shell.
        }
      }
      if (!cancelled) setBranch(null);
    };
    void resolve();
    return () => {
      cancelled = true;
    };
  }, [workspaceInfos, workspace, projection?.actorId]);

  useEffect(() => {
    if (projection?.actorId) store.visit(projection.actorId);
  }, [store, projection?.actorId]);

  const stage = registry.resolveWorkbenchStage();
  const sidebarSections = registry.getSidebarSections();
  const railActions = registry.getRailActions();
  const panelPages = registry.getPanelPages();
  const commands = registry.getCommands();
  const railPageIds = new Set(railActions.map((action) => action.pageId).filter(Boolean));
  const railVisible = !props.newChat && state.railOpen && (hostedToolbar ? Boolean(projection) : railActions.length > 0);
  const overviewVisible = hostedToolbar && railVisible && !state.drawer;
  const railTitle = locale.toLowerCase().startsWith("zh") ? "会话侧栏" : "Session Rail";
  const toolActions = ["builtin.terminal", "builtin.code-review", "builtin.files"]
    .flatMap(pageId => railActions.filter(action => action.pageId === pageId));
  const drawerPage = state.drawer ? registry.resolvePanelPage(state.drawer.pageId) : null;
  const isFiles = state.drawer?.pageId === "builtin.files";
  const isReview = state.drawer?.pageId === "builtin.code-review";
  const isWidePane = isFiles || isReview;
  const widePaneName = isReview ? ["Review pane", "审查窗格"] : ["File pane", "文件窗格"];
  const expandedLabel = locale.toLowerCase().startsWith("zh")
    ? (widePaneExpanded ? "还原" : "展开") + widePaneName[1]
    : (widePaneExpanded ? "Restore " : "Expand ") + widePaneName[0].toLowerCase();
  const drawerTitle = drawerPage?.localizeTitle?.(locale) ?? state.drawer?.title ?? "";

  const openRailAction = (action: (typeof railActions)[number]) => {
    if (action.pageId) workbenchCtx.openPanel(action.pageId);
    else void action.onSelect?.(workbenchCtx);
  };

  const paletteItems: Array<{ key: string; label: string; description: string; run: () => void }> = useMemo(() => {
    const query = paletteQuery.trim().toLowerCase();
    const list: Array<{ key: string; label: string; description: string; run: () => void }> = [];
    for (const cmd of commands as readonly UiExtensionCommand[]) {
      list.push({
        key: `cmd:${cmd.id}`,
        label: `/${cmd.id}`,
        description: cmd.localizeDescription?.(locale) ?? cmd.description,
        run: () => {
          void cmd.run?.(workbenchCtx);
          store.closeCommandPalette();
        },
      });
    }
    for (const page of panelPages) {
      list.push({
        key: `panel:${page.id}`,
        label: `${labels.panel}: ${page.localizeTitle?.(locale) ?? page.title}`,
        description: page.id,
        run: () => {
          workbenchCtx.openPanel(page.id);
          store.closeCommandPalette();
        },
      });
    }
    for (const action of hostActions ?? []) {
      list.push({
        key: `host:${action.id}`,
        label: action.label,
        description: action.id,
        run: () => {
          action.onSelect();
          store.closeCommandPalette();
        },
      });
    }
    if (!query) return list;
    return list.filter(
      (item) => item.label.toLowerCase().includes(query) || item.description.toLowerCase().includes(query),
    );
  }, [commands, panelPages, hostActions, paletteQuery, workbenchCtx, store, locale, labels]);

  const drawerTab: UiPanelPageTab | null = state.drawer
    ? { id: state.drawer.pageId, pageId: state.drawer.pageId, title: drawerTitle, params: state.drawer.params ?? undefined }
    : null;

  const sidebar = (sidebarHost || state.sidebarOpen) && sidebarSections.length > 0 ? (
    <aside data-duya-sidebar="extensions" className={styles.sidebar}>
            {sidebarSections.map((section) => (
              <section key={section.id} data-duya-sidebar-section={section.id} className={styles.sidebarSection}>
                {section.render(workbenchCtx)}
              </section>
            ))}
          </aside>
  ) : null;

  const moreMenu = (
          <Menu label={labels.more} placement="bottom-end">
            {hostedToolbar && <MenuItem icon="search" onClick={() => { setPaletteQuery(""); store.openCommandPalette(); }}>{labels.openCommands}</MenuItem>}
            {onToggleRawMode && (
              <MenuItem icon="inspector" aria-pressed={rawMode} onClick={onToggleRawMode}>{labels.toggleRaw}</MenuItem>
            )}
            {(hostActions ?? []).map((action) => (
              <MenuItem key={action.id} icon={action.icon} disabled={action.disabled} onClick={action.onSelect}>
                {action.label}
              </MenuItem>
            ))}
            {hostedToolbar && railActions.filter(action => !toolActions.includes(action)).map(action => (
              <MenuItem key={action.id} icon={action.icon} onClick={() => openRailAction(action)}>
                {action.localizeLabel?.(locale) ?? action.label}
              </MenuItem>
            ))}
            {panelPages.filter((page) => !railPageIds.has(page.id)).map((page) => (
              <MenuItem key={page.id} icon={page.icon ?? "panel"} onClick={() => workbenchCtx.openPanel(page.id)}>
                {page.localizeTitle?.(locale) ?? page.title}
              </MenuItem>
            ))}
          </Menu>
  );
  const attachedToolbar = titleActions && createPortal(
    <div className={styles.topActions} role="toolbar" aria-label={railTitle}>
      {projection && !props.newChat && <>
        <IconButton icon="sessionRail" label={railTitle} aria-expanded={overviewVisible}
          onClick={() => {
            if (overviewVisible) store.hideRail();
            else if (state.drawer) store.closeDrawer();
            else store.showRail();
          }} />
        {toolActions.map(action => {
          const open = railVisible && state.drawer?.pageId === action.pageId;
          return <IconButton key={action.id} icon={action.icon ?? "panel"}
            label={action.localizeLabel?.(locale) ?? action.label} aria-expanded={open}
            onClick={() => { if (open) store.hideRail(); else openRailAction(action); }} />;
        })}
      </>}
      {moreMenu}
    </div>, titleActions);
  return (
    <div
      data-duya-workbench="extension-driven"
      className={styles.workbench}
      data-sidebar={!sidebarHost && state.sidebarOpen && sidebarSections.length > 0 ? "true" : "false"}
      data-host-sidebar={Boolean(sidebarHost)}
      data-session-toolbar={hostedToolbar || undefined}
      data-rail={railVisible ? "shown" : "hidden"}
      data-wide-pane={railVisible && isWidePane ? widePaneExpanded ? "expanded" : "split" : undefined}
      data-drawer={!railVisible ? "none" : state.drawer ? "open" : overviewVisible ? "session" : "nav"}
    >
      {attachedToolbar}
      <header className={styles.header} data-hosted={hostedToolbar || undefined}>
        <div className={styles.headerLeft}>
          {!sidebarHost && <IconButton icon="panel" label={labels.toggleSidebar} aria-expanded={state.sidebarOpen}
            onClick={() => store.toggleSidebar()} />}
          <IconButton icon="search" label={labels.openCommands} shortcut={["⌘", "K"]}
            onClick={() => {
              setPaletteQuery("");
              store.openCommandPalette();
            }} />
          {!sidebarHost && <>
            <IconButton icon="back" label={labels.back} disabled={!canGoBack} onClick={() => stepHistory(-1)} />
            <IconButton icon="arrowRight" label={labels.forward} disabled={!canGoForward} onClick={() => stepHistory(1)} />
          </>}
        </div>

        <h1 className={styles.sessionTitle} title={title}>{title}</h1>

        <div className={styles.headerRight}>
          {moreMenu}
          <IconButton icon="panelRight" label={state.railOpen ? labels.togglePanels : labels.showRail}
            aria-expanded={Boolean(state.drawer)}
            disabled={railActions.length === 0 && panelPages.length === 0}
            onClick={() => {
              // Hidden rail: the first click only brings the rail back, never opens a panel blindly.
              if (!state.railOpen) {
                store.showRail();
                return;
              }
              if (state.drawer) store.closeDrawer();
              else workbenchCtx.openPanel(railActions[0]?.pageId ?? panelPages[0]?.id ?? "");
            }} />
        </div>
      </header>

      <div className={styles.body}>
        {sidebar && (sidebarHost ? createPortal(sidebar, sidebarHost.mount) : sidebar)}

        <main className={styles.stage} inert={railVisible && isWidePane && widePaneExpanded}>
          {stage?.render({
            ...props,
            workspaceMeta: { name: workspaceName, branch, environment: labels.localWorkspace },
            openPanel: (pageId, params) => { workbenchCtx.openPanel(pageId, undefined, params); },
          }) ?? null}
        </main>

        {railVisible && (
          <aside className={styles.drawer} data-duya-drawer={state.drawer ? "open" : overviewVisible ? "session" : "nav"}
            aria-label={overviewVisible ? railTitle : labels.panels}>
            {state.drawer && drawerTab ? (
              <>
                <div className={styles.drawerHeader}>
                  {!hostedToolbar && <IconButton icon="back" label={labels.back} onClick={() => store.closeDrawer()} />}
                  <span className={styles.drawerTitle} title={drawerTitle}>{drawerTitle}</span>
                  {isWidePane && <IconButton icon={widePaneExpanded ? "minimize" : "maximize"} label={expandedLabel}
                    aria-pressed={widePaneExpanded} onClick={() => setWidePaneExpanded(value => !value)} />}
                  <IconButton icon="close" label={`${labels.close} ${drawerTitle}`} onClick={() => hostedToolbar ? store.hideRail() : store.closeDrawer()} />
                </div>
                {!hostedToolbar && <div className={styles.drawerTabs} role="tablist" aria-label={labels.panels}>
                  {railActions.map((action) => (
                    <IconButton key={action.id} icon={action.icon ?? "panel"}
                      label={action.localizeLabel?.(locale) ?? action.label}
                      aria-current={action.pageId === state.drawer?.pageId ? "true" : undefined}
                      onClick={() => openRailAction(action)} />
                  ))}
                </div>}
                <div className={styles.drawerBody} role={hostedToolbar ? undefined : "tabpanel"}>
                  <PanelCardErrorBoundary key={state.drawer.pageId} title={drawerTitle}>
                    {drawerPage ? drawerPage.render(drawerTab, workbenchCtx) : (
                      <div className="text-xs text-[var(--muted)]">Missing panel renderer: {state.drawer.pageId}</div>
                    )}
                  </PanelCardErrorBoundary>
                </div>
              </>
            ) : overviewVisible && projection ? (
              <div className={styles.drawerBody}>
                <SessionRail key={projection.actorId} projection={projection} workspace={workspace} branch={branch}
                  locale={locale} onRun={props.onRunAgentCommand} />
              </div>
            ) : (
              <>
                <div className={styles.railHeader}>
                  {workspaceName ? (
                    <p className={styles.workspaceLocation} title={workspace ?? undefined}>
                      <span className={styles.auxHeading}>{labels.workspaceLocation}</span>
                      <span className={styles.workspaceName}>{workspaceName}</span>
                    </p>
                  ) : (
                    <span className={styles.railHeaderSpacer} />
                  )}
                  <IconButton icon="panelRight" label={labels.hideRail} onClick={() => store.hideRail()} />
                </div>
                <nav className={styles.railList} aria-label={labels.panels}>
                  {railActions.map((action) => (
                    <ListRow key={action.id} actions={[undefined, undefined, action.badge?.(workbenchCtx)]}>
                      <button type="button" className={styles.rowButton} onClick={() => openRailAction(action)}>
                        <ListItemLabel icon={action.icon}>{action.localizeLabel?.(locale) ?? action.label}</ListItemLabel>
                      </button>
                    </ListRow>
                  ))}
                </nav>
              </>
            )}
          </aside>
        )}
      </div>

      {state.commandPaletteOpen ? (
        <div
          role="dialog"
          aria-label={labels.palette}
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-20"
          onClick={() => store.closeCommandPalette()}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-xl border border-[var(--command-menu-border)] bg-[var(--command-menu-bg)] shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <input
              type="text"
              autoFocus
              value={paletteQuery}
              onChange={(e) => setPaletteQuery(e.target.value)}
              aria-label={labels.search}
              placeholder={labels.search}
              className="w-full border-b border-[var(--border-weak)] bg-transparent px-3.5 py-2.5 text-xs text-[var(--text)] outline-none"
            />
            <div className="max-h-64 overflow-y-auto p-1.5">
              {paletteItems.length === 0 ? (
                <div className="px-3 py-2 text-xs text-[var(--command-menu-muted)]">
                  {labels.noCommands}
                </div>
              ) : (
                paletteItems.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={item.run}
                    className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs hover:bg-[var(--command-menu-selected)]"
                  >
                    <span className="font-medium text-[var(--text)]">{item.label}</span>
                    <span className="text-[11px] text-[var(--command-menu-muted)]">
                      {item.description}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
