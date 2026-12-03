import { Panel, SplitPane, TabBar } from "@duya/ui/workspace";
import React, {
  Component,
  useEffect,
  useMemo,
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
import { useUiLocale } from "../runtime/locale";
import { shellMessages } from "./messages";
import { paneIdsInColumn } from "./wall-layout";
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
 * Owns only chrome geometry (collapsible sidebar, session stage, multi-column
 * panel wall, and command palette); all business panels, sidebar sections, rail
 * buttons, and message renderers are contributed by extensions.
 */
export function WorkbenchShell(props: WorkbenchShellProps) {
  const {
  projection,
  sessions = [],
  registry,
  theme,
  rawMode,
  markdown,
  onSelectSession,
  onCreateSession,
  onToggleRawMode,
  store: externalStore,
  } = props;
  const [stageWidth, setStageWidth] = useState(65);
  const locale = useUiLocale();
  const labels = shellMessages(locale);
  const store = useMemo(() => externalStore ?? new WorkbenchStore(), [externalStore]);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [paletteQuery, setPaletteQuery] = useState("");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        store.setCommandPaletteOpen(!store.getSnapshot().commandPaletteOpen);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [store]);

  const workbenchCtx: UiWorkbenchContext = useMemo(
    () => ({
      theme,
      rawMode,
      activeActorId: projection?.actorId ?? null,
      activeProjection: projection,
      sessions,
      markdown,
      openPanel: (pageId, title, params) => {
        const desc = registry.resolvePanelPage(pageId);
        return store.openPanel(
          pageId,
          title ?? (desc?.localizeTitle?.(locale) ?? desc?.title) ?? pageId,
          params,
          desc?.multiInstance ?? false,
          title === undefined,
        );
      },
      closePanel: (tabId) => store.closePanel(tabId),
      selectSession: onSelectSession,
      createSession: onCreateSession,
      toggleRawMode: onToggleRawMode,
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
      locale,
    ],
  );

  const stage = registry.resolveWorkbenchStage();

  const sidebarSections = registry.getSidebarSections();
  const railActions = registry.getRailActions();
  const panelPages = registry.getPanelPages();
  const commands = registry.getCommands();

  const tabById = useMemo(() => {
    const map = new Map<string, UiPanelPageTab>();
    for (const tab of state.tabs) map.set(tab.id, tab);
    return map;
  }, [state.tabs]);

  const filteredCommands: Array<{
    key: string;
    label: string;
    description: string;
    run: () => void;
  }> = useMemo(() => {
    const query = paletteQuery.trim().toLowerCase();
    const list: Array<{
      key: string;
      label: string;
      description: string;
      run: () => void;
    }> = [];

    for (const cmd of commands as readonly UiExtensionCommand[]) {
      list.push({
        key: `cmd:${cmd.id}`,
        label: `/${cmd.id}`,
        description: cmd.localizeDescription?.(locale) ?? cmd.description,
        run: () => {
          void cmd.run?.(workbenchCtx);
          store.setCommandPaletteOpen(false);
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
          store.setCommandPaletteOpen(false);
        },
      });
    }
    if (!query) return list;
    return list.filter(
      (item) =>
        item.label.toLowerCase().includes(query) ||
        item.description.toLowerCase().includes(query),
    );
  }, [commands, panelPages, paletteQuery, workbenchCtx, store, locale, labels]);

  const renderPanelCard = (tab: UiPanelPageTab) => {
    const page = registry.resolvePanelPage(tab.pageId);
    const expanded = state.layout.expandedPaneId === tab.id;
    const title = tab.usePageTitle && page ? page.localizeTitle?.(locale) ?? page.title : tab.title;
    return (
      <Panel key={tab.id} id={`workbench-panel-${tab.id}`} title={title} tab={tab.pageId} tabPanel={expanded} icon={page?.icon} actions={
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label={`${labels.toggleExpand} ${title}`}
              onClick={() => store.togglePaneExpanded(tab.id)}
              className="rounded px-1.5 py-0.5 text-[11px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
            >
              {expanded ? labels.restore : labels.expand}
            </button>
            <button
              type="button"
              aria-label={`${labels.close} ${title}`}
              onClick={() => store.closePanel(tab.id)}
              className="rounded px-1.5 py-0.5 text-[11px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
            >
              ×
            </button>
          </div>
        }>
          <PanelCardErrorBoundary title={title}>
            {page ? (
              page.render(tab, workbenchCtx)
            ) : (
              <div className="text-xs text-[var(--muted)]">
                Missing panel renderer: {tab.pageId}
              </div>
            )}
          </PanelCardErrorBoundary>
      </Panel>
    );
  };

  return (
    <div
      data-duya-workbench="extension-driven"
      className="flex h-full min-h-0 w-full flex-col bg-[var(--shell-bg)] text-[var(--text)]"
    >
      <header className="flex items-center justify-between border-b border-[var(--border-weak)] px-3 py-2 text-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label={labels.toggleSidebar}
            onClick={() => store.toggleSidebar()}
            className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[var(--text)] hover:bg-[var(--surface-hover)]"
          >
            {labels.sidebar}
          </button>
          {railActions.map((action) => (
            <button
              key={action.id}
              type="button"
              onClick={() => void action.onSelect(workbenchCtx)}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[var(--text)] hover:bg-[var(--surface-hover)]"
            >
              {action.localizeLabel?.(locale) ?? action.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label={labels.openCommands}
            onClick={() => {
              setPaletteQuery("");
              store.setCommandPaletteOpen(true);
            }}
            className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[var(--muted)] hover:text-[var(--text)]"
          >
            {labels.commands}
          </button>
          {onToggleRawMode ? (
            <button
              type="button"
              aria-label={labels.toggleRaw}
              onClick={onToggleRawMode}
              className={`rounded-md border px-2 py-1 ${
                rawMode
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border)] bg-[var(--surface)] text-[var(--muted)]"
              }`}
            >
              {labels.raw}
            </button>
          ) : null}
          {state.tabs.length > 0 ? (
            <button
              type="button"
              aria-label={labels.togglePanels}
              onClick={() => store.togglePanel()}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[var(--text)]"
            >
              {labels.panels} ({state.tabs.length})
            </button>
          ) : null}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {state.sidebarOpen && sidebarSections.length > 0 ? (
          <aside
            data-duya-sidebar="extensions"
            className="flex w-64 shrink-0 flex-col gap-4 overflow-y-auto border-r border-[var(--border-weak)] bg-[var(--sidebar-surface)] p-3"
          >
            {sidebarSections.map((section) => (
              <div key={section.id} data-duya-sidebar-section={section.id} className="space-y-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                  {section.localizeTitle?.(locale) ?? section.title}
                </div>
                {section.render(workbenchCtx)}
              </div>
            ))}
          </aside>
        ) : null}

        <SplitPane value={stageWidth} onChange={setStageWidth} label={labels.panels}
          min={35} max={80} primary={<div className="flex min-w-0 flex-1 flex-col bg-[var(--main-bg)]">
            {stage?.render(props) ?? null}
          </div>} secondary={state.panelOpen && state.tabs.length > 0 ? (
          <aside
            data-duya-panel-wall="true"
            className="flex min-w-0 flex-1 flex-col gap-2 overflow-hidden bg-[var(--bg-surface-1)] p-2"
          >
            {state.layout.expandedPaneId && tabById.get(state.layout.expandedPaneId) ? (
              <>
                <TabBar label={labels.panels} selected={state.layout.expandedPaneId}
                  items={state.tabs.map(tab => ({ id: tab.id, label: tab.title,
                    panelId: tab.id === state.layout.expandedPaneId ? `workbench-panel-${tab.id}` : undefined }))}
                  onSelect={id => { if (id !== state.layout.expandedPaneId) store.togglePaneExpanded(id); }} />
                {renderPanelCard(tabById.get(state.layout.expandedPaneId)!)}
              </>
            ) : (
              <div className="flex min-h-0 flex-1 gap-2">{Array.from({ length: state.layout.columns }, (_, colIdx) => {
                const paneIds = paneIdsInColumn(state.layout, colIdx);
                return (
                  <div
                    key={`col:${colIdx}`}
                    className="flex min-w-0 flex-1 flex-col gap-2 overflow-hidden"
                  >
                    {paneIds
                      .map((id) => tabById.get(id))
                      .filter((t): t is UiPanelPageTab => Boolean(t))
                      .map(renderPanelCard)}
                  </div>
                );
              })}</div>
            )}
          </aside>
        ) : null} />
      </div>

      {state.commandPaletteOpen ? (
        <div
          role="dialog"
          aria-label={labels.palette}
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-20"
          onClick={() => store.setCommandPaletteOpen(false)}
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
              aria-label={labels.filter}
              placeholder={labels.search}
              className="w-full border-b border-[var(--border-weak)] bg-transparent px-3.5 py-2.5 text-xs text-[var(--text)] outline-none"
            />
            <div className="max-h-64 overflow-y-auto p-1.5">
              {filteredCommands.length === 0 ? (
                <div className="px-3 py-2 text-xs text-[var(--command-menu-muted)]">
                  {labels.noCommands}
                </div>
              ) : (
                filteredCommands.map((item) => (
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
