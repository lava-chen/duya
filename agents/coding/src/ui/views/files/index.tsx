import { AttachableSelection } from "../../coding-attachments";
import { Icon, IconButton, Menu, MenuItem, MenuSeparator, MenuSubmenu } from "@duya/ui/primitives";
import { TreeView, type TreeItem } from "@duya/ui/workspace";
import { CodeBlock } from "@duya/ui/agent";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { UiExtension } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { fileMessages } from "./messages";
import type { SourceLine } from "./source-lines";
import styles from "./files.module.css";

export interface UiFileEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "directory";
}

/** Paths are relative to the workspace; the host must enforce its boundary. */
export interface UiFilesPort {
  list(workspace: string, path: string, actorId: string): Promise<ReadonlyArray<UiFileEntry>>;
  read(workspace: string, path: string, actorId: string): Promise<string>;
}

type Folder = { state: "loading" | "error" } | { state: "ready"; entries: readonly UiFileEntry[] };
type FileTab = { path: string; preview: boolean };
const NUMBERED_LINE_LIMIT = 10_000;
const filename = (path: string) => path.split("/").at(-1) ?? path;
const KEY_MODIFIER = typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘" : "Ctrl";

function FilesPanel({ port, workspace, actorId, request }: {
  port?: UiFilesPort; workspace: string | null; actorId: string; request?: Readonly<Record<string, unknown>> | null;
}) {
  const labels = fileMessages(useUiLocale());
  const [tabs, setTabs] = useState<{ items: FileTab[]; selected: string }>({ items: [], selected: "" });
  const [treeVisible, setTreeVisible] = useState(true);
  const [position, setPosition] = useState<"left" | "right">("right");
  const [wrap, setWrap] = useState(true);
  const [previewTabs, setPreviewTabs] = useState(true);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string[]>([]);
  const [folders, setFolders] = useState<Record<string, Folder>>({});
  const [revision, setRevision] = useState(0);
  const [focusTree, setFocusTree] = useState(0);
  const pending = useRef(new Set<string>());
  const treeInput = useRef<HTMLInputElement>(null);
  const path = tabs.selected;

  function showFile(path: string, keep = false) {
    setTabs(current => {
      const pinned = keep || !previewTabs;
      const existing = current.items.find(item => item.path === path);
      if (existing) return {
        items: pinned && existing.preview ? current.items.map(item => item.path === path ? { ...item, preview: false } : item) : current.items,
        selected: path,
      };
      const added = { path, preview: !pinned };
      const previousPreview = current.items.findIndex(item => item.preview);
      const items = [...current.items];
      if (!pinned && previousPreview >= 0) items.splice(previousPreview, 1, added);
      else items.push(added);
      return { items, selected: path };
    });
  }

  useEffect(() => {
    if (typeof request?.path === "string") showFile(request.path);
  // The same open request must not reopen a tab after the user closes it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  function closeFile(path: string) {
    setTabs(current => {
      const index = current.items.findIndex(item => item.path === path);
      const items = current.items.filter(item => item.path !== path);
      return { items, selected: current.selected === path ? items[Math.max(0, index - 1)]?.path ?? "" : current.selected };
    });
  }

  useEffect(() => () => { pending.current = new Set(); }, [port, workspace, actorId]);
  useEffect(() => {
    if (!port || !workspace) return;
    const requested = pending.current;
    for (const folderPath of ["", ...expanded]) {
      if (requested.has(folderPath)) continue;
      requested.add(folderPath);
      setFolders(current => ({ ...current, [folderPath]: { state: "loading" } }));
      void port.list(workspace, folderPath, actorId).then(
        entries => {
          if (requested === pending.current) setFolders(current => ({ ...current, [folderPath]: { state: "ready", entries } }));
        },
        () => {
          if (requested === pending.current) setFolders(current => ({ ...current, [folderPath]: { state: "error" } }));
        },
      );
    }
  }, [port, workspace, actorId, expanded, revision]);

  useEffect(() => {
    if (focusTree) {
      treeInput.current?.focus();
      treeInput.current?.select();
    }
  }, [focusTree]);

  function findInTree() {
    setTreeVisible(true);
    setFocusTree(value => value + 1);
  }

  function refresh() {
    pending.current = new Set();
    setFolders({});
    setRevision(value => value + 1);
  }

  const needle = query.trim().toLocaleLowerCase();
  const autoExpanded = new Set<string>();
  function tree(folderPath: string, visited = new Set<string>()): TreeItem[] {
    const folder = folders[folderPath];
    if (folder?.state !== "ready") return [];
    const items: TreeItem[] = [];
    for (const item of folder.entries) {
      if (visited.has(item.path)) continue;
      const directory = item.kind === "directory";
      const children = directory ? tree(item.path, new Set([...visited, item.path])) : undefined;
      const childrenState = folders[item.path]?.state;
      if (needle && !item.path.toLocaleLowerCase().includes(needle) && !children?.length) continue;
      if (needle && children?.length) autoExpanded.add(item.path);
      const status = expanded.includes(item.path) && childrenState !== "ready"
        ? <span className={styles.entryStatus} aria-label={childrenState === "error" ? labels.loadError : labels.loading}>{childrenState === "error" ? "!" : "…"}</span>
        : null;
      items.push({ id: item.path, children, label: <span className={styles.entry} title={item.path}>
        {directory ? <span className={styles.chevron} data-expanded={expanded.includes(item.path) || autoExpanded.has(item.path) || undefined}><Icon name="chevron" size="sm" /></span> : <Icon name="file" size="sm" />}
        <span className={styles.ellipsis}>{item.name}</span>{status}
      </span> });
    }
    return items;
  }
  const items = tree("");
  const visibleExpanded = [...new Set([...expanded, ...autoExpanded])];

  if (!port || !workspace) return <p className={styles.unavailable}>{port ? labels.noWorkspace : labels.unavailable}</p>;
  return <section className={styles.panel} aria-label={labels.title} onKeyDown={event => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (event.shiftKey && event.key.toLowerCase() === "y") { event.preventDefault(); setTreeVisible(value => !value); }
    if (!event.shiftKey && event.key.toLowerCase() === "p") { event.preventDefault(); findInTree(); }
  }}>
    {tabs.items.length > 0 && <div className={styles.tabs} role="group" aria-label={labels.tabs}>
      {tabs.items.map(tab => <div key={tab.path} className={styles.tab} data-active={tab.path === path || undefined} data-preview={tab.preview || undefined}>
        <button type="button" className={styles.tabTitle} aria-current={tab.path === path ? "true" : undefined} title={tab.path}
          onClick={() => showFile(tab.path)} onDoubleClick={() => showFile(tab.path, true)}>{filename(tab.path)}</button>
        <IconButton icon="close" label={`${labels.close} ${filename(tab.path)}`} onClick={() => closeFile(tab.path)} />
      </div>)}
    </div>}
    <div className={styles.toolbar}>
      <span className={styles.ellipsis} title={path}>{path}</span>
      <IconButton icon="refresh" label={labels.refresh} onClick={refresh} />
      <IconButton icon="sessionRail" aria-pressed={treeVisible} label={treeVisible ? labels.hideTree : labels.showTree}
        shortcut={[KEY_MODIFIER, "Shift", "Y"]} onClick={() => setTreeVisible(value => !value)} />
      <Menu label={labels.options} placement="bottom-end">
        <MenuItem icon="search" shortcut={KEY_MODIFIER + "+P"} onClick={findInTree}>{labels.find}</MenuItem>
        <MenuItem checked={treeVisible} onClick={() => setTreeVisible(value => !value)}>{labels.showTree}</MenuItem>
        <MenuSubmenu label={labels.position} value={labels[position]}>
          <MenuItem checked={position === "left"} onClick={() => setPosition("left")}>{labels.left}</MenuItem>
          <MenuItem checked={position === "right"} onClick={() => setPosition("right")}>{labels.right}</MenuItem>
        </MenuSubmenu>
        <MenuItem disabled={!expanded.length && !needle} onClick={() => { setExpanded([]); setQuery(""); }}>{labels.collapse}</MenuItem>
        <MenuSeparator />
        <MenuItem checked={previewTabs} onClick={() => {
          if (previewTabs) setTabs(current => ({ ...current, items: current.items.map(tab => ({ ...tab, preview: false })) }));
          setPreviewTabs(value => !value);
        }}>{labels.previewTabs}</MenuItem>
        {tabs.items.find(tab => tab.path === path)?.preview && <MenuItem onClick={() => showFile(path, true)}>{labels.pin}</MenuItem>}
        <MenuItem checked={wrap} onClick={() => setWrap(value => !value)}>{labels.wrap}</MenuItem>
      </Menu>
    </div>
    <div className={styles.body} data-tree={treeVisible ? position : undefined}>
      <div className={styles.viewer}>
        {path ? <FilePreview key={path} port={port} workspace={workspace} path={path} actorId={actorId} wrap={wrap}
          request={request?.path === path ? request : undefined} /> :
          <div className={styles.emptyState}><Icon name="folder" /><strong>{labels.select}</strong><span>{labels.selectHint}</span></div>}
      </div>
      {treeVisible && <aside className={styles.treePane} aria-label={labels.tree}>
        <div className={styles.filter}><Icon name="search" size="sm" /><input type="search" ref={treeInput}
          aria-label={labels.filter} placeholder={labels.filter} value={query} onChange={event => setQuery(event.target.value)} /></div>
        <div className={styles.treeScroll}>
          {folders[""]?.state === "loading" && <p role="status">{labels.loading}</p>}
          {folders[""]?.state === "error" && <p role="alert">{labels.loadError}</p>}
          {folders[""]?.state === "ready" && items.length === 0 && <p role="status">{needle ? labels.noMatches : labels.empty}</p>}
          <TreeView label={labels.tree} items={items} selected={path || undefined} expanded={visibleExpanded}
            onToggle={id => {
              if (autoExpanded.has(id)) { setQuery(""); setExpanded(current => current.filter(path => path !== id)); return; }
              if (folders[id]?.state === "error") {
                pending.current.delete(id);
                setRevision(value => value + 1);
              }
              setExpanded(current => current.includes(id) && folders[id]?.state !== "error"
                ? current.filter(path => path !== id) : current.includes(id) ? current : [...current, id]);
            }}
            onSelect={id => showFile(id)} />
        </div>
      </aside>}
    </div>
  </section>;
}

function FilePreview({ port, workspace, path, actorId, wrap, request }: {
  port: UiFilesPort; workspace: string; path: string; actorId: string; wrap: boolean; request?: Readonly<Record<string, unknown>>;
}) {
  const labels = fileMessages(useUiLocale());
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [syntax, setSyntax] = useState<SourceLine[] | null>(null);
  const [line, setLine] = useState(0);
  const target = useRef<HTMLSpanElement | null>(null);
  const requestedLine = typeof request?.line === "number" && Number.isSafeInteger(request.line) && request.line > 0 ? request.line : 0;
  useEffect(() => {
    if (requestedLine && content !== null) {
      setLine(requestedLine);
      target.current?.scrollIntoView?.({ block: "center" });
    }
  }, [request, requestedLine, content]);
  useEffect(() => {
    let active = true;
    void port.read(workspace, path, actorId).then(text => {
      if (!active) return;
      const source = text.replace(/\r\n?/g, "\n");
      setContent(source);
      setError(false);
      setSyntax(null);
      // Plain text remains usable while the syntax bundle loads or for larger files.
      if (source.length <= 100_000) void import("./syntax").then(({ highlightSource }) => {
        if (active) setSyntax(highlightSource(path, source));
      }).catch(() => {});
    }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [port, workspace, path, actorId]);
  const lines = useMemo(() => {
    if (content === null) return [];
    const split = content.split("\n", NUMBERED_LINE_LIMIT + 1);
    if (split.length > NUMBERED_LINE_LIMIT) return null;
    return syntax ?? split.map(text => [{ text, className: undefined }]);
  }, [syntax, content]);
  if (error) return <p className={styles.unavailable} role="alert">{labels.readError}</p>;
  if (content === null) return <p className={styles.unavailable} role="status">{labels.loading}</p>;
  const preview = !lines ? <CodeBlock className={styles.code} data-wrap={wrap} data-plain tabIndex={0} aria-label={path}>{content}</CodeBlock> : <CodeBlock className={styles.code} data-wrap={wrap} tabIndex={0} aria-label={path}>
    {lines.map((tokens, index) => <React.Fragment key={index}>
      <span ref={requestedLine === index + 1 ? target : undefined} className={styles.line} data-active={line === index + 1 || undefined} onClick={() => setLine(index + 1)}>
        <span aria-hidden="true" className={styles.lineNumber}>{index + 1}</span>
        <span className={styles.source}>{tokens.map((token, at) => <span key={at} className={token.className}>{token.text}</span>)}</span>
      </span>{index < lines.length - 1 ? "\n" : null}
    </React.Fragment>)}
  </CodeBlock>;
  return <AttachableSelection key={path} actorId={actorId} name={path.split("/").at(-1) || "File selection"}
    origin={{ kind: "workspace_selection", path }}>{preview}</AttachableSelection>;
}

export function createFilesUiExtension(port?: UiFilesPort): UiExtension {
  return {
    name: "builtin.ui.files",
    register(api) {
      api.registerPanelPage?.({ id: "builtin.files", title: "Files", localizeTitle: locale => fileMessages(locale).title, icon: "files", render: (tab, ctx) => {
        const workspace = ctx.sessions.find((session) => session.actorId === ctx.activeActorId)?.workspace ?? null;
        const actorId = ctx.activeActorId ?? "";
        return <FilesPanel key={actorId + ":" + (workspace ?? "")} port={port} workspace={workspace} actorId={actorId}
          request={tab.params} />;
      } });
      api.registerRailAction?.({ id: "builtin.rail.files", label: "Files", localizeLabel: locale => fileMessages(locale).title, icon: "files", pageId: "builtin.files", order: 10 });
      api.registerCommand?.({ id: "files", description: "Open workspace files", localizeDescription: (locale) => fileMessages(locale).command, run: (ctx) => { ctx.openPanel("builtin.files"); } });
    },
  };
}
