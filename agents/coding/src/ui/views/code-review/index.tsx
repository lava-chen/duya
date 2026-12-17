import { Icon, IconButton, Menu, MenuItem, MenuSearch, MenuSeparator, MenuSubmenu } from "@duya/ui/primitives";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceReviewFile, WorkspaceReviewList, WorkspaceReviewPatch, WorkspaceReviewQuery } from "@duya/plugin/session";
import type { UiExtension, UiWorkbenchContext } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { reviewMessages } from "./messages";
import { changedSpan, pairLines, parsePatch, type Line } from "./patch";
import styles from "./review.module.css";

export type UiReviewFile = WorkspaceReviewFile;
export interface UiReviewPort {
  list(workspace: string, actorId: string, query: WorkspaceReviewQuery): Promise<WorkspaceReviewList>;
  diff(workspace: string, path: string, actorId: string, query: WorkspaceReviewQuery): Promise<WorkspaceReviewPatch>;
}

type Labels = ReturnType<typeof reviewMessages>;
type Display = { split: boolean; wrap: boolean; highlight: boolean };
type Context = { port: UiReviewPort; workspace: string; actorId: string };

const filename = (path: string) => path.split("/").at(-1) ?? path;
const dirname = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

function Counts({ file }: { file: UiReviewFile }) {
  return <span className={styles.counts}>
    {file.additions !== null && file.additions > 0 && <span data-count="add">+{file.additions}</span>}
    {file.removals !== null && file.removals > 0 && <span data-count="remove">−{file.removals}</span>}
  </span>;
}

function DiffText({ line, counterpart, highlight }: { line: Line; counterpart?: Line; highlight: boolean }) {
  if (!highlight || !counterpart || line.type === "context" || counterpart.content === line.content) return line.content;
  const [before, change, after] = changedSpan(line.content, counterpart.content);
  return <>{before}<mark className={styles.word}>{change}</mark>{after}</>;
}

function PatchView({ patch, display, labels }: { patch: WorkspaceReviewPatch; display: Display; labels: Labels }) {
  const hunks = useMemo(() => parsePatch(patch.patch), [patch.patch]);
  return <div className={styles.patch} data-layout={display.split ? "split" : "unified"} data-wrap={display.wrap}>
    {patch.binary && <p className={styles.status}>{labels.binary}</p>}
    {patch.truncated && <p className={styles.status}>{labels.truncated}</p>}
    {!patch.binary && !patch.truncated && !hunks.length && <p className={styles.status}>{labels.noText}</p>}
    {hunks.map((hunk, index) => {
      const previous = hunks[index - 1];
      const before = previous ? previous.oldEnd : 1;
      const gap = Math.max(0, hunk.oldStart - before);
      const counterparts = new Map<Line, Line>();
      const pairs = pairLines(hunk.lines);
      for (const { old, next } of pairs) {
        if (old && next && old !== next) { counterparts.set(old, next); counterparts.set(next, old); }
      }
      return <div className={styles.hunk} key={index}>
        {hunk.head && <div className={styles.hunkHeader} title={hunk.head}>
          {gap > 0 ? `${gap.toLocaleString()} ${labels.unchanged}` : hunk.head}
        </div>}
        {display.split ? pairs.map(({ old, next }, row) =>
          <div className={styles.pair} key={row}>
            {[{ line: old, peer: next, number: old?.old }, { line: next, peer: old, number: next?.next }].map((side, column) =>
              <div className={styles.splitLine} data-kind={side.line?.type ?? "gap"} key={column}>
                <span className={styles.lineNumber} aria-hidden="true">{side.number}</span>
                <code>{side.line && <DiffText line={side.line} counterpart={side.peer} highlight={display.highlight} />}</code>
              </div>)}
          </div>) : hunk.lines.map((line, row) =>
          <div className={styles.unifiedLine} data-kind={line.type} key={row}>
            <span className={styles.lineNumber} aria-hidden="true">{line.old}</span>
            <span className={styles.lineNumber} aria-hidden="true">{line.next}</span>
            <span className={styles.marker} aria-hidden="true">{line.type === "add" ? "+" : line.type === "remove" ? "−" : ""}</span>
            <code><DiffText line={line} counterpart={counterparts.get(line)} highlight={display.highlight} /></code>
          </div>)}
      </div>;
    })}
  </div>;
}

function ReviewFile({ file, open, viewed, toggle, toggleViewed, display, context, query, revision, labels, openFile }: {
  file: UiReviewFile; open: boolean; viewed: boolean; toggle(): void; toggleViewed(): void;
  display: Display; context: Context; query: WorkspaceReviewQuery; revision: number; labels: Labels; openFile(): void;
}) {
  const node = useRef<HTMLElement>(null);
  const [near, setNear] = useState(false);
  const [loaded, setLoaded] = useState<{ query: WorkspaceReviewQuery; revision: number; patch?: WorkspaceReviewPatch; error?: boolean }>();
  const [copyError, setCopyError] = useState(false);
  const { port, workspace, actorId } = context;
  useEffect(() => {
    if (!open) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const element = node.current;
    if (!element) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setNear(true); observer.disconnect(); }
    }, { rootMargin: "350px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [open]);
  useEffect(() => {
    if (!near || !open || (loaded?.query === query && loaded.revision === revision)) return;
    let active = true;
    void port.diff(workspace, file.path, actorId, query).then(patch => {
      if (active) setLoaded({ query, revision, patch });
    }, () => { if (active) setLoaded({ query, revision, error: true }); });
    return () => { active = false; };
  }, [near, open, loaded, query, revision, port, workspace, actorId, file.path]);
  const current = loaded?.query === query && loaded.revision === revision ? loaded : undefined;
  const mark = viewed ? labels.unmarkViewed : labels.markViewed;
  const copy = async (value: string) => {
    try { await navigator.clipboard.writeText(value); setCopyError(false); } catch { setCopyError(true); }
  };
  return <section ref={node} className={styles.file} aria-label={file.path} data-viewed={viewed || undefined}>
    <header className={styles.fileHeader}>
      <button type="button" className={styles.fileToggle} onClick={toggle} aria-expanded={open} title={file.path}>
        <span className={styles.chevron} data-open={open || undefined}><Icon name="chevron" size="sm" /></span>
        <Icon name="file" size="sm" />
        <span className={styles.fileName}>{filename(file.path)}</span>
        <span className={styles.directory}>{dirname(file.path)}</span>
      </button>
      <Counts file={file} />
      <IconButton icon="check" label={mark} aria-pressed={viewed} onClick={toggleViewed} />
      <Menu label={labels.actions} placement="bottom-end">
        <MenuSubmenu label={labels.copy}>
          <MenuItem onClick={() => { void copy(file.path); }}>{labels.copyRelative}</MenuItem>
          <MenuItem onClick={() => { void copy(workspace.replace(/[/\\]+$/, "") + "/" + file.path); }}>{labels.copyAbsolute}</MenuItem>
          <MenuItem onClick={() => { void copy(filename(file.path)); }}>{labels.copyName}</MenuItem>
        </MenuSubmenu>
        <MenuItem onClick={toggleViewed}>{mark}</MenuItem>
        {file.status !== "deleted" && <MenuItem icon="file" onClick={openFile}>{labels.open}</MenuItem>}
      </Menu>
    </header>
    {copyError && <p role="alert" className={styles.status}>{labels.copyError}</p>}
    {open && (current?.error ? <p role="alert" className={styles.status}>{labels.diffError}</p>
      : current?.patch ? <PatchView patch={current.patch} display={display} labels={labels} />
        : <p role="status" className={styles.status}>{labels.loadingDiff}</p>)}
  </section>;
}

function GitReview({ context, labels, openFile }: { context: Context; labels: Labels; openFile(path: string): void }) {
  const [base, setBase] = useState<string>();
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const query = useMemo(() => ({ base, ignoreWhitespace }), [base, ignoreWhitespace]);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<WorkspaceReviewList>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [filter, setFilter] = useState("");
  const [branchFilter, setBranchFilter] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState("");
  const [viewed, setViewed] = useState<Set<string>>(new Set());
  const [showFiles, setShowFiles] = useState(true);
  const [side, setSide] = useState<"left" | "right">("right");
  const [showSearch, setShowSearch] = useState(false);
  const [group, setGroup] = useState(false);
  const [display, setDisplay] = useState<Display>({ split: false, wrap: true, highlight: true });
  const search = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const { port, workspace, actorId } = context;

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError("");
    void port.list(workspace, actorId, query).then(next => {
      if (!active) return;
      setResult(next);
      setBusy(false);
      setExpanded(current => {
        const keep = next.files.filter(file => current.has(file.path)).map(file => file.path);
        return new Set(keep.length ? keep : next.files.slice(0, 1).map(file => file.path));
      });
      setSelected(current => next.files.some(file => file.path === current) ? current : next.files[0]?.path ?? "");
    }, failure => {
      if (active) {
        setError(failure instanceof Error ? failure.message : labels.error);
        setBusy(false);
        setResult(undefined);
      }
    });
    return () => { active = false; };
  }, [port, workspace, actorId, query, revision, labels.error]);

  useEffect(() => { if (showSearch) search.current?.focus(); }, [showSearch]);

  const shownFiles = useMemo(() => {
    const needle = filter.trim().toLocaleLowerCase();
    return (result?.files ?? []).filter(file => !needle || file.path.toLocaleLowerCase().includes(needle));
  }, [result, filter]);
  const shownBranches = (result?.branches ?? []).filter(branch => branch.toLocaleLowerCase().includes(branchFilter.trim().toLocaleLowerCase()));
  const groups = useMemo(() => {
    const grouped = new Map<string, UiReviewFile[]>();
    for (const file of shownFiles) {
      const key = group ? dirname(file.path) : "";
      const items = grouped.get(key) ?? [];
      items.push(file);
      grouped.set(key, items);
    }
    return grouped;
  }, [shownFiles, group]);

  function compare(branch?: string) {
    if (branch === base) return;
    setBase(branch); setViewed(new Set()); setExpanded(new Set());
  }

  function toggleFile(path: string, force = false) {
    setSelected(path);
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(path) && !force) next.delete(path);
      else next.add(path);
      return next;
    });
    if (force) {
      const node = [...(content.current?.querySelectorAll("section[aria-label]") ?? [])]
        .find(node => node.getAttribute("aria-label") === path);
      node?.scrollIntoView?.({ block: "start" });
    }
  }

  const toggleSearch = () => {
    if (showSearch) { setShowSearch(false); setFilter(""); }
    else { setShowFiles(true); setShowSearch(true); }
  };
  const toggleDisplay = (key: keyof Display) => setDisplay(previous => ({ ...previous, [key]: !previous[key] }));

  return <section className={styles.review} aria-label={labels.title} onKeyDown={event => {
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "y") {
      event.preventDefault(); setShowFiles(show => !show);
    }
  }}>
    <div className={styles.toolbar}>
      <Menu label={labels.compare} placement="bottom-start" triggerClassName={`duya-menu-trigger ${styles.compare}`}
        trigger={<><span>{base ?? result?.branch ?? labels.detached}</span><Icon name="arrowRight" size="sm" /><span>{labels.working}</span><Icon name="chevronDown" size="sm" /></>}>
        <MenuItem checked={!base} onClick={() => compare()}>{labels.uncommitted}</MenuItem>
        <MenuSubmenu label={labels.compare} value={base}>
          <MenuSearch value={branchFilter} onChange={setBranchFilter} label={labels.branchSearch} placeholder={labels.branchSearch} />
          <MenuSeparator />
          {shownBranches.map(branch => <MenuItem checked={base === branch} key={branch} onClick={() => compare(branch)}>{branch}</MenuItem>)}
        </MenuSubmenu>
      </Menu>
      <span className={styles.spacer} />
      <IconButton icon="search" label={labels.search} aria-pressed={showSearch} onClick={toggleSearch} />
      <IconButton icon="sessionRail" label={showFiles ? labels.hideFiles : labels.showFiles} aria-pressed={showFiles} onClick={() => setShowFiles(value => !value)} />
      <Menu label={labels.filters} placement="bottom-end">
        <MenuItem checked={showFiles} onClick={() => setShowFiles(value => !value)}>{labels.showFiles}</MenuItem>
        <MenuSubmenu label={labels.fileListPosition} value={labels[side]}>
          <MenuItem checked={side === "left"} onClick={() => setSide("left")}>{labels.left}</MenuItem>
          <MenuItem checked={side === "right"} onClick={() => setSide("right")}>{labels.right}</MenuItem>
        </MenuSubmenu>
        <MenuItem checked={group} onClick={() => setGroup(value => !value)}>{labels.group}</MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => setExpanded(new Set())}>{labels.collapse}</MenuItem>
        <MenuItem onClick={() => setExpanded(new Set(shownFiles.map(file => file.path)))}>{labels.expand}</MenuItem>
        <MenuSeparator />
        <MenuItem checked={display.split} onClick={() => toggleDisplay("split")}>{labels.sideBySide}</MenuItem>
        <MenuItem checked={display.wrap} onClick={() => toggleDisplay("wrap")}>{labels.wrap}</MenuItem>
        <MenuItem checked={display.highlight} onClick={() => toggleDisplay("highlight")}>{labels.words}</MenuItem>
        <MenuItem checked={ignoreWhitespace} onClick={() => setIgnoreWhitespace(value => !value)}>{labels.whitespace}</MenuItem>
        <MenuSeparator />
        <MenuItem icon="refresh" onClick={() => setRevision(index => index + 1)}>{labels.refresh}</MenuItem>
      </Menu>
    </div>
    <div className={styles.body} data-file-list={showFiles ? side : undefined}>
      <div className={styles.main} ref={content} aria-busy={busy}>
        {busy && <p role="status" className={styles.status}>{labels.loading}</p>}
        {!busy && error && <p role="alert" className={styles.status}>{error}</p>}
        {!busy && result && !result.isGitRepo && <p className={styles.status}>{labels.notGit}</p>}
        {!busy && result?.isGitRepo && shownFiles.length === 0 && <p className={styles.status}>{filter ? labels.noMatch : labels.empty}</p>}
        {!busy && result?.truncated && <p className={styles.status}>{labels.moreFiles}</p>}
        {!busy && shownFiles.map(file => <ReviewFile key={file.path} file={file} open={expanded.has(file.path)}
          viewed={viewed.has(file.path)} toggle={() => toggleFile(file.path)} toggleViewed={() => setViewed(current => {
            const next = new Set(current);
            if (next.has(file.path)) next.delete(file.path); else next.add(file.path);
            return next;
          })}
          labels={labels} display={display} context={context} query={query} revision={revision} openFile={() => openFile(file.path)} />)}
      </div>
      {showFiles && <aside className={styles.fileList} aria-label={labels.files}>
        {showSearch && <input ref={search} type="search" className={styles.search} aria-label={labels.search}
          placeholder={labels.search} value={filter} onChange={event => setFilter(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape") toggleSearch(); }} />}
        <div className={styles.filesScroll}>
          {[...groups].map(([directory, files]) => <React.Fragment key={directory}>
            {directory && <div className={styles.folder} title={directory}><Icon name="folder" size="sm" /><span>{directory}</span></div>}
            {files.map(file => <button className={styles.fileRow} key={file.path} type="button"
              aria-current={file.path === selected ? "true" : undefined} data-viewed={viewed.has(file.path) || undefined}
              data-status={file.status} title={file.path} onClick={() => toggleFile(file.path, true)}>
              <Icon name={viewed.has(file.path) ? "check" : "file"} size="sm" />
              <span className={styles.fileName}>{filename(file.path)}</span>
              {!group && <span className={styles.directory}>{dirname(file.path)}</span>}
              <Counts file={file} />
            </button>)}
          </React.Fragment>)}
        </div>
      </aside>}
    </div>
  </section>;
}

function ReviewPanel({ port, ctx }: { port?: UiReviewPort; ctx: UiWorkbenchContext }) {
  const labels = reviewMessages(useUiLocale());
  const actorId = ctx.activeActorId;
  const workspace = ctx.sessions.find(session => session.actorId === actorId)?.workspace;
  if (!port) return <p className={styles.status}>{labels.unavailable}</p>;
  if (!workspace || !actorId) return <p className={styles.status}>{labels.noWorkspace}</p>;
  return <GitReview key={JSON.stringify([actorId, workspace])} context={{ port, workspace, actorId }} labels={labels}
    openFile={path => { ctx.openPanel("builtin.files", undefined, { path }); }} />;
}

export function createCodeReviewUiExtension(port?: UiReviewPort): UiExtension {
  const label = (locale: string) => reviewMessages(locale).title;
  return { name: "builtin.ui.code-review", register(api) {
    api.registerPanelPage?.({ id: "builtin.code-review", title: "Changes", localizeTitle: label, icon: "changes",
      render: (_tab, ctx) => <ReviewPanel port={port} ctx={ctx} /> });
    api.registerRailAction?.({ id: "builtin.rail.code-review", label: "Changes", localizeLabel: label, icon: "squareDiff", pageId: "builtin.code-review", order: 20 });
    api.registerCommand?.({ id: "code-review", description: "Open code review", localizeDescription: locale => reviewMessages(locale).command,
      run: ctx => { ctx.openPanel("builtin.code-review"); } });
  } };
}
