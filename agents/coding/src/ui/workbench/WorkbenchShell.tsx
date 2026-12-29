import { SessionBranchContext } from "./runtime/session-branch";
import { PaneResizeHandle } from "@duya/ui/workspace";
import { createPortal } from "react-dom";
import { Button, Dialog, IconButton, ListItemLabel, ListRow, Menu, MenuItem } from "@duya/ui/primitives";
import React, {
  Component,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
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
import { shellMessages } from "./messages";
import { CodingTitles, useSessionTitles } from "./session-title";
import { SessionRail } from "./session-rail";
import { CommandPalette, type PaletteItem } from "./command-palette";
import { BACKGROUND_TASKS_PANEL } from "../extensions/panel-ids";
import { inboxItems, processJobId } from "./runtime/inbox-items";
import { jobRequest, requestJobAction } from "./runtime/process-job-actions";
import { isSessionRunning } from "../../presentation/index.js";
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

const EMPTY_SESSIONS: NonNullable<UiShellRenderProps["sessions"]> = [];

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
    processJobSession,
    sidebarHost,
    sessions: rawSessions = EMPTY_SESSIONS,
    readSession,
    registry,
    theme,
    rawMode,
    markdown,
    onSelectSession,
    onCreateSession,
    onSend,
    onSteer,
    onToggleRawMode,
    onChooseWorkspace,
    hostActions,
    store: externalStore,
  } = props;
  const titleService = useContext(CodingTitles);
  const sessions = useSessionTitles(rawSessions, projection, readSession, titleService);
  const locale = useUiLocale();
  const branchActions = useContext(SessionBranchContext);
  const labels = shellMessages(locale);
  const titleActions = sidebarHost?.titleActionsMount;
  const hostedToolbar = Boolean(titleActions);
  const store = useMemo(() => externalStore ?? new WorkbenchStore(!hostedToolbar), [externalStore, hostedToolbar]);
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [branch, setBranch] = useState<string | null>(null);
  const [widePaneExpanded, setWidePaneExpanded] = useState(false);
  const [drawerWidth, setDrawerWidth] = useState<number>();
  const drawerId = useId();
  const shellBody = useRef<HTMLDivElement>(null);
  const stageRoot = useRef<HTMLElement>(null);
  const focusPending = useCallback((key: string) => {
    const target = Array.from(stageRoot.current?.querySelectorAll<HTMLElement>("[data-duya-pending-target]") ?? [])
      .find(node => node.dataset.duyaPendingTarget === key);
    if (!target) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
  }, []);
  const clampDrawer = (width: number) => setDrawerWidth(Math.min(900, Math.max(240, Math.round(width))));
  const [shortcutNotice, setShortcutNotice] = useState<{ actorId: string; text: string; error?: boolean }>();
  const shortcutScope = useRef(processJobSession);
  shortcutScope.current = processJobSession;
  const shortcutPending = useRef<string | undefined>(undefined);
  const jobId = useMemo(() => {
    const foreground = inboxItems(projection).find(item => item.source === "bash" && item.status === "running" && item.detached === false);
    return foreground && processJobId(foreground);
  }, [projection]);
  useEffect(() => { setShortcutNotice(undefined); }, [processJobSession?.actorId]);
  useEffect(() => {
    if (!shortcutNotice) return;
    const timeout = setTimeout(() => setShortcutNotice(undefined), shortcutNotice.error ? 8000 : 3500);
    return () => clearTimeout(timeout);
  }, [shortcutNotice]);

  useEffect(() => {
    const jobs = processJobSession?.processJobs;
    const actorId = processJobSession?.actorId;
    if (!jobs || !actorId || !jobId || actorId !== projection?.actorId) return;
    const zh = locale.toLowerCase().startsWith("zh");
    const onDetach = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.repeat
        || event.isComposing || event.defaultPrevented || event.key.toLowerCase() !== "b"
        || sidebarHost?.mount.closest("[hidden]")) return;
      event.preventDefault();
      const requestId = `${actorId}:${jobId}`;
      if (shortcutPending.current === requestId) return;
      shortcutPending.current = requestId;
      setShortcutNotice(undefined);
      const publish = (text: string, error?: boolean) => {
        if (shortcutScope.current?.actorId === actorId) setShortcutNotice({ actorId, text, error });
      };
      void jobRequest(() => jobs.read(jobId), zh).then(async snapshot => {
        if (shortcutScope.current?.actorId !== actorId || snapshot.status !== "running" || snapshot.detached) return;
        await requestJobAction(jobs, jobId, "detach", zh);
        publish(zh ? "已转入后台。" : "Sent to background.");
      }).catch(error => publish(error instanceof Error ? error.message : String(error), true)).finally(() => {
        if (shortcutPending.current === requestId) shortcutPending.current = undefined;
      });
    };
    window.addEventListener("keydown", onDetach);
    return () => window.removeEventListener("keydown", onDetach);
  }, [jobId, processJobSession, projection?.actorId, sidebarHost?.mount, locale]);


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
      processJobSession: processJobSession?.actorId === projection?.actorId ? processJobSession : undefined,
      sessions,
      readSession,
      markdown,
      openPanel: (pageId, title, params) => {
        const page = registry.resolvePanelPage(pageId);
        store.openDrawer(pageId, title ?? page?.localizeTitle?.(locale) ?? page?.title ?? pageId, params);
        return pageId;
      },
      closePanel: () => store.closeDrawer(),
      selectSession: onSelectSession,
      createSession: onCreateSession,
      sendMessage: onSend || onSteer ? (text: string) => (projection && isSessionRunning(projection) && onSteer ? onSteer(text) : onSend?.(text)) : undefined,
      toggleRawMode: onToggleRawMode,
      chooseWorkspace: onChooseWorkspace,
    }),
    [
      theme,
      rawMode,
      projection,
      processJobSession,
      sessions,
      readSession,
      markdown,
      registry,
      store,
      onSelectSession,
      onCreateSession,
      onSend,
      onSteer,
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
  const title = props.newChat ? labels.newSession : session?.title || labels.codingSession;
  const zh = locale.toLowerCase().startsWith("zh");
  const renameLabel = zh ? "重命名会话" : "Rename conversation";
  const [rename, setRename] = useState<{ id: string; draft: string }>();
  const [renameError, setRenameError] = useState(false);
  const [renameBusy, setRenameBusy] = useState(false);
  const saveTitle = async () => {
    if (!titleService || !rename || renameBusy || !rename.draft.trim()) return;
    setRenameBusy(true);
    setRenameError(false);
    try {
      const result = await titleService.request("coding-title-rename", { id: rename.id, title: rename.draft });
      if (typeof result !== "string") throw new Error("Title could not be saved.");
      titleService.changed();
      setRename(undefined);
    } catch { setRenameError(true); }
    finally { setRenameBusy(false); }
  };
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
  const hasInbox = panelPages.some(page => page.id === BACKGROUND_TASKS_PANEL);
  const hasFilesPanel = panelPages.some(page => page.id === "builtin.files");
  const hasCodeReviewPanel = panelPages.some(page => page.id === "builtin.code-review");
  const hasReadSession = Boolean(readSession);
  const hasRunAgentCommand = Boolean(props.onRunAgentCommand);
  const runAgentCommandRef = useRef(props.onRunAgentCommand);
  runAgentCommandRef.current = props.onRunAgentCommand;
  // Stabilize SessionRail callbacks through refs so streaming projection updates do not defeat React.memo.
  const handleRunAgentCommand = useCallback(
    (name: string, argument: string) => {
      const run = runAgentCommandRef.current;
      return run ? run(name, argument) : Promise.resolve();
    },
    [],
  );
  const openChildAction = useCallback((actorId: string) => {
    ctxRef.current.openPanel(BACKGROUND_TASKS_PANEL, undefined, { actorId });
  }, []);
  const openJobAction = useCallback((jobId?: string) => {
    ctxRef.current.openPanel(BACKGROUND_TASKS_PANEL, undefined, jobId ? { jobId } : undefined);
  }, []);
  const openWorkspaceFilesAction = useCallback(() => {
    ctxRef.current.openPanel("builtin.files");
  }, []);
  const openFile = useCallback((path: string) => {
    ctxRef.current.openPanel("builtin.files", undefined, { path });
  }, []);
  const openChangesAction = useCallback(() => {
    ctxRef.current.openPanel("builtin.code-review");
  }, []);
  const railOnRun = hasRunAgentCommand ? handleRunAgentCommand : undefined;
  const openChild = hasInbox && hasReadSession ? openChildAction : undefined;
  const openJob = hasInbox ? openJobAction : undefined;
  const openWorkspaceFiles = hasFilesPanel ? openWorkspaceFilesAction : undefined;
  const openChanges = hasCodeReviewPanel ? openChangesAction : undefined;
  const railPageIds = new Set(railActions.map((action) => action.pageId).filter(Boolean));
  const railVisible = !props.newChat && state.railOpen && (hostedToolbar ? Boolean(projection) : railActions.length > 0);
  const overviewVisible = hostedToolbar && railVisible && !state.drawer;
  const railTitle = locale.toLowerCase().startsWith("zh") ? "会话侧栏" : "Session Rail";
  const inboxAction = railActions.find(action => action.pageId === BACKGROUND_TASKS_PANEL);
  const inboxBadgeId = useId();
  const inboxBadge = inboxAction?.badge?.(workbenchCtx);
  const toolActions = [
    ...["builtin.terminal", "builtin.code-review", "builtin.files"]
      .flatMap(pageId => railActions.filter(action => action.pageId === pageId)),
    ...railActions.filter(action => action.pageId?.startsWith("extension:")),
  ];
  const drawerPage = state.drawer ? registry.resolvePanelPage(state.drawer.pageId) : null;
  const contributedDrawerMissing = Boolean(state.drawer?.pageId.startsWith("extension:") && !drawerPage);
  useEffect(() => {
    if (contributedDrawerMissing && store.getState().drawer?.pageId === state.drawer?.pageId) store.closeDrawer();
  }, [contributedDrawerMissing, state.drawer?.pageId, store]);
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

  const paletteItems = useMemo(() => {
    const list: PaletteItem[] = [];
    const seenSessions = sessions.filter(row => !row.parentActorId).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    if (onSelectSession) for (const session of seenSessions) {
      const title = session.title?.trim();
      list.push({
        key: `session:${session.actorId}`, label: title || labels.newSession, icon: "coding",
        description: session.workspace?.split(/[\\/]/).filter(Boolean).at(-1) ?? "",
        keywords: session.workspace ?? undefined,
        run: () => { store.closeCommandPalette(); void onSelectSession(session.actorId); },
      });
    }
    for (const cmd of commands as readonly UiExtensionCommand[]) {
      list.push({
        icon: "terminal",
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
        icon: page.icon ?? "panel",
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
        icon: action.icon ?? "settings",
        key: `host:${action.id}`,
        label: action.label,
        description: action.id,
        run: () => {
          action.onSelect();
          store.closeCommandPalette();
        },
      });
    }
    return list;
  }, [commands, panelPages, hostActions, workbenchCtx, store, locale, labels, sessions, onSelectSession]);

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
            {titleService && session && !session.parentActorId && !props.newChat && <MenuItem onClick={() => {
              setRenameError(false);
              setRename({ id: session.actorId, draft: session.title ?? "" });
            }}>{renameLabel}</MenuItem>}
            {branchActions && <>
              <MenuItem icon="branch" disabled={!branchActions.canFork} title={branchActions.blockedReason} onClick={branchActions.fork}>
                {zh ? "创建会话分支" : "Fork conversation"}
              </MenuItem>
              <MenuItem icon="pencil" disabled={!branchActions.canEditLast}
                title={branchActions.blockedReason ?? (!branchActions.canEditLast
                  ? (zh ? "上一条消息没有可编辑的还原点" : "The last message has no editable checkpoint") : undefined)}
                onClick={branchActions.editLast}>{zh ? "编辑上一条消息" : "Edit last message"}</MenuItem>
              {branchActions.blockedReason && <span className="duya-menu-label" role="note">{branchActions.blockedReason}</span>}
            </>}
            {hostedToolbar && <MenuItem icon="search" onClick={() => { store.openCommandPalette(); }}>{labels.openCommands}</MenuItem>}
            {onToggleRawMode && (
              <MenuItem icon="inspector" aria-pressed={rawMode} onClick={onToggleRawMode}>{labels.toggleRaw}</MenuItem>
            )}
            {(hostActions ?? []).map((action) => (
              <MenuItem key={action.id} icon={action.icon} disabled={action.disabled} onClick={action.onSelect}>
                {action.label}
              </MenuItem>
            ))}
            {hostedToolbar && railActions.filter(action => !toolActions.includes(action) && action !== inboxAction).map(action => (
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
  const inboxButton = projection && !props.newChat && inboxAction ? (() => {
    const open = railVisible && state.drawer?.pageId === BACKGROUND_TASKS_PANEL;
    return <span className={styles.inboxButton}>
      <IconButton icon={inboxAction.icon ?? "archive"} label={inboxAction.localizeLabel?.(locale) ?? inboxAction.label}
        aria-expanded={open} aria-describedby={inboxBadge ? inboxBadgeId : undefined}
        onClick={() => { if (open) store.closeDrawer(); else openRailAction(inboxAction); }} />
      {inboxBadge && <span id={inboxBadgeId} className={styles.inboxBadge}>{inboxBadge}</span>}
    </span>;
  })() : null;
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
      {inboxButton}
      {moreMenu}
    </div>, titleActions);
  return (
    <div
      data-duya-workbench="extension-driven"
      className={styles.workbench}
      style={drawerWidth === undefined ? undefined : { "--coding-user-drawer-width": `${drawerWidth}px` } as CSSProperties}
      data-drawer-resized={drawerWidth !== undefined || undefined}
      data-sidebar={!sidebarHost && state.sidebarOpen && sidebarSections.length > 0 ? "true" : "false"}
      data-host-sidebar={Boolean(sidebarHost)}
      data-session-toolbar={hostedToolbar || undefined}
      data-rail={railVisible ? "shown" : "hidden"}
      data-wide-pane={railVisible && isWidePane ? widePaneExpanded ? "expanded" : "split" : undefined}
      data-drawer={!railVisible ? "none" : state.drawer ? "open" : overviewVisible ? "session" : "nav"}
    >
      {attachedToolbar}
      {rename && <Dialog title={renameLabel} onClose={() => { if (!renameBusy) setRename(undefined); }}>
        <form onSubmit={event => { event.preventDefault(); void saveTitle(); }}>
          <input className="duya-input" autoFocus aria-label={renameLabel} maxLength={96} value={rename.draft}
            onChange={event => setRename({ ...rename, draft: event.currentTarget.value })} />
          {renameError && <p role="alert">{zh ? "标题未保存，请重试。" : "Title was not saved. Try again."}</p>}
          <div className="duya-settings-actions">
            <Button disabled={renameBusy} onClick={() => setRename(undefined)}>{zh ? "取消" : "Cancel"}</Button>
            <Button type="submit" disabled={renameBusy || !rename.draft.trim()}>{zh ? "保存" : "Save"}</Button>
          </div>
        </form>
      </Dialog>}
      {shortcutNotice && shortcutNotice.actorId === projection?.actorId &&
        <span className={styles.shortcutNotice} data-error={shortcutNotice.error} role={shortcutNotice.error ? "alert" : "status"}>{shortcutNotice.text}</span>}
      <header className={styles.header} data-hosted={hostedToolbar || undefined}>
        <div className={styles.headerLeft}>
          {!sidebarHost && <IconButton icon="panel" label={labels.toggleSidebar} aria-expanded={state.sidebarOpen}
            onClick={() => store.toggleSidebar()} />}
          <IconButton icon="search" label={labels.openCommands} shortcut={["⌘", "K"]}
            onClick={() => {
              store.openCommandPalette();
            }} />
          {!sidebarHost && <>
            <IconButton icon="back" label={labels.back} disabled={!canGoBack} onClick={() => stepHistory(-1)} />
            <IconButton icon="arrowRight" label={labels.forward} disabled={!canGoForward} onClick={() => stepHistory(1)} />
          </>}
        </div>

        <h1 className={styles.sessionTitle} title={title}>{title}</h1>

        <div className={styles.headerRight}>
          {inboxButton}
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

      <div className={styles.body} ref={shellBody}>
        {sidebar && (sidebarHost ? createPortal(sidebar, sidebarHost.mount) : sidebar)}

        <main ref={stageRoot} className={styles.stage} inert={railVisible && isWidePane && widePaneExpanded}>
          {stage?.render({
            ...props,
            composerCommands: commands.flatMap(command=>command.run?[{
              name:command.id,description:command.localizeDescription?.(locale)??command.description,
              source:"UI plugin",argument:command.argument,run:async(argument:string)=>{await command.run?.(workbenchCtx,argument);},
            }]:[]),
            workspaceMeta: { name: workspaceName, branch, environment: labels.localWorkspace },
            openPanel: (pageId, params) => { workbenchCtx.openPanel(pageId, undefined, params); },
          }) ?? null}
        </main>

        {railVisible && (
          <aside id={drawerId} className={styles.drawer} data-duya-drawer={state.drawer ? "open" : overviewVisible ? "session" : "nav"}
            data-inbox={state.drawer?.pageId === BACKGROUND_TASKS_PANEL || undefined}
            aria-label={overviewVisible ? railTitle : labels.panels}>
            {state.drawer && !widePaneExpanded && <PaneResizeHandle label={labels.resizePanel} controls={drawerId}
              bounds={shellBody} side="end" className={styles.drawerResize}
              onResize={width => width === undefined ? setDrawerWidth(undefined) : clampDrawer(width)} />}
            {state.drawer && drawerTab ? (
              <>
                <div className={styles.drawerHeader}>
                  {!hostedToolbar && state.drawer.pageId !== BACKGROUND_TASKS_PANEL && <IconButton icon="back" label={labels.back} onClick={() => store.closeDrawer()} />}
                  <span className={styles.drawerTitle} title={drawerTitle}>{drawerTitle}</span>
                  {isWidePane && <IconButton icon={widePaneExpanded ? "minimize" : "maximize"} label={expandedLabel}
                    aria-pressed={widePaneExpanded} onClick={() => setWidePaneExpanded(value => !value)} />}
                  <IconButton icon="close" label={`${labels.close} ${drawerTitle}`} onClick={() => hostedToolbar ? store.hideRail() : store.closeDrawer()} />
                </div>
                {!hostedToolbar && state.drawer.pageId !== BACKGROUND_TASKS_PANEL && <div className={styles.drawerTabs} role="tablist" aria-label={labels.panels}>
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
                  locale={locale} onRun={railOnRun} focusPending={focusPending} canFocusApproval={Boolean(props.permissionSession)} processJobSession={processJobSession}
                  openChild={openChild}
                  openJob={openJob}
                  openWorkspaceFiles={openWorkspaceFiles}
                  openFile={openFile}
                  openChanges={openChanges} />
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

      {state.commandPaletteOpen && <CommandPalette items={paletteItems} title={labels.palette}
        search={locale.toLowerCase().startsWith("zh") ? "搜索会话、工作区和命令…" : "Search sessions, workspaces and commands…"}
        empty={locale.toLowerCase().startsWith("zh") ? "没有匹配结果" : "No matching results"}
        closeLabel={labels.close} onClose={() => store.closeCommandPalette()} />}
    </div>
  );
}
