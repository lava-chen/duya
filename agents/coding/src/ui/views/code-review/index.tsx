import { Button, Icon, IconButton, Menu, MenuItem, MenuSearch, MenuSeparator, MenuSubmenu } from "@duya/ui/primitives";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceReviewFile, WorkspaceReviewList, WorkspaceReviewPatch, WorkspaceReviewQuery } from "@duya/plugin/session";
import type { UiExtension, UiWorkbenchContext } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { DiffCommentCard, DiffCommentDraftCard } from "./diff-comment-cards";
import {
  clampFocusLineToCommentable,
  extractPatchSideLines,
  formatDiffCommentsForAgent,
  orderLineRange,
  readDiffComments,
  remapDiffCommentsThroughPatchChange,
  toDenseSideLines,
  writeDiffComments,
  type DiffCommentSide,
  type DiffReviewComment,
} from "./diff-comments";
import { reviewMessages } from "./messages";
import { changedSpan, pairLines, parsePatch, type Hunk, type Line } from "./patch";
import styles from "./review.module.css";

export type UiReviewFile = WorkspaceReviewFile;
export interface UiReviewPort {
  list(workspace: string, actorId: string, query: WorkspaceReviewQuery): Promise<WorkspaceReviewList>;
  diff(workspace: string, path: string, actorId: string, query: WorkspaceReviewQuery): Promise<WorkspaceReviewPatch>;
}

type Labels = ReturnType<typeof reviewMessages>;
type Display = { split: boolean; wrap: boolean; highlight: boolean };
type Context = { port: UiReviewPort; workspace: string; actorId: string };
type NewDiffComment = {
  filePath: string;
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
  body: string;
  excerpt?: string;
};
type CommentTarget = { side: DiffCommentSide; lineNumber: number };
type DraftAnchor = { hunkIndex: number; side: DiffCommentSide; anchorLine: number; startLine: number; endLine: number };
type DragState = { hunkIndex: number; side: DiffCommentSide; anchorLine: number; focusLine: number };

const EMPTY_COMMENTS: readonly DiffReviewComment[] = [];

const filename = (path: string) => path.split("/").at(-1) ?? path;
const dirname = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

function createCommentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function commentTargetForLine(line: Line, column?: "old" | "next"): CommentTarget | undefined {
  if (column === "old") {
    return line.type === "remove" && line.old !== undefined && line.old > 0
      ? { side: "old", lineNumber: line.old }
      : undefined;
  }
  if (column === "next") {
    return line.next !== undefined && line.next > 0
      ? { side: "next", lineNumber: line.next }
      : undefined;
  }
  if (line.type === "remove") {
    return line.old !== undefined && line.old > 0 ? { side: "old", lineNumber: line.old } : undefined;
  }
  return line.next !== undefined && line.next > 0 ? { side: "next", lineNumber: line.next } : undefined;
}

function buildCommentableSet(lines: readonly Line[], side: DiffCommentSide): Set<number> {
  const result = new Set<number>();
  for (const line of lines) {
    const target = commentTargetForLine(line);
    if (target && target.side === side) result.add(target.lineNumber);
  }
  return result;
}

function isLineInRange(
  target: CommentTarget | undefined,
  hunkIndex: number,
  active: { hunkIndex: number; side: DiffCommentSide; startLine: number; endLine: number } | null,
): boolean {
  if (!target || !active) return false;
  return (
    active.hunkIndex === hunkIndex &&
    active.side === target.side &&
    target.lineNumber >= active.startLine &&
    target.lineNumber <= active.endLine
  );
}

function commentAnchorKey(side: DiffCommentSide, lineNumber: number): string {
  return `${side}:${lineNumber}`;
}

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

function PatchView({
  filePath,
  patch,
  display,
  labels,
  locale,
  comments,
  onAddComment,
  onEditComment,
  onDeleteComment,
}: {
  filePath: string;
  patch: WorkspaceReviewPatch;
  display: Display;
  labels: Labels;
  locale: string;
  comments: readonly DiffReviewComment[];
  onAddComment(comment: NewDiffComment): void;
  onEditComment(id: string, body: string): void;
  onDeleteComment(id: string): void;
}) {
  const hunks = useMemo(() => parsePatch(patch.patch), [patch.patch]);
  const sideLinesBySide = useMemo(() => ({
    next: extractPatchSideLines(hunks, "next"),
    old: extractPatchSideLines(hunks, "old"),
  }), [hunks]);
  const commentableByHunk = useMemo(() => hunks.map(hunk => ({
    next: buildCommentableSet(hunk.lines, "next"),
    old: buildCommentableSet(hunk.lines, "old"),
  })), [hunks]);
  const commentsByAnchor = useMemo(() => {
    const map = new Map<string, DiffReviewComment[]>();
    for (const comment of comments) {
      const key = commentAnchorKey(comment.side, comment.endLine);
      const list = map.get(key) ?? [];
      list.push(comment);
      map.set(key, list);
    }
    return map;
  }, [comments]);

  const [draft, setDraft] = useState<DraftAnchor | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    const handleMouseUp = () => {
      const active = dragRef.current;
      if (!active) return;
      dragRef.current = null;
      setDrag(null);
      if (active.focusLine !== active.anchorLine) {
        const range = orderLineRange(active.anchorLine, active.focusLine);
        setDraft({ hunkIndex: active.hunkIndex, side: active.side, anchorLine: active.anchorLine, ...range });
      }
    };
    window.addEventListener("mouseup", handleMouseUp);
    return () => window.removeEventListener("mouseup", handleMouseUp);
  }, []);

  const activeRange = useMemo(() => {
    if (drag) {
      return { hunkIndex: drag.hunkIndex, side: drag.side, ...orderLineRange(drag.anchorLine, drag.focusLine) };
    }
    if (draft) {
      return { hunkIndex: draft.hunkIndex, side: draft.side, startLine: draft.startLine, endLine: draft.endLine };
    }
    return null;
  }, [drag, draft]);

  const openDraftForLine = (
    event: React.MouseEvent,
    hunkIndex: number,
    target: CommentTarget,
    commentableLines: ReadonlySet<number>,
  ) => {
    event.stopPropagation();
    if (event.shiftKey && draft && draft.hunkIndex === hunkIndex && draft.side === target.side) {
      const focusLine = clampFocusLineToCommentable(draft.anchorLine, target.lineNumber, commentableLines);
      setDraft({ ...draft, ...orderLineRange(draft.anchorLine, focusLine) });
      return;
    }
    setDraft({
      hunkIndex,
      side: target.side,
      anchorLine: target.lineNumber,
      startLine: target.lineNumber,
      endLine: target.lineNumber,
    });
  };

  const handleLineMouseDown = (
    event: React.MouseEvent,
    hunkIndex: number,
    target: CommentTarget | undefined,
    commentableLines: ReadonlySet<number>,
  ) => {
    if (!target || event.button !== 0) return;
    if (event.shiftKey && draft && draft.hunkIndex === hunkIndex && draft.side === target.side) {
      event.preventDefault();
      const focusLine = clampFocusLineToCommentable(draft.anchorLine, target.lineNumber, commentableLines);
      setDraft({ ...draft, ...orderLineRange(draft.anchorLine, focusLine) });
      return;
    }
    const next: DragState = { hunkIndex, side: target.side, anchorLine: target.lineNumber, focusLine: target.lineNumber };
    dragRef.current = next;
    setDrag(next);
  };

  const handleLineMouseEnter = (
    hunkIndex: number,
    target: CommentTarget | undefined,
    commentableLines: ReadonlySet<number>,
  ) => {
    const active = dragRef.current;
    if (!active || !target || active.hunkIndex !== hunkIndex || active.side !== target.side) return;
    const clamped = clampFocusLineToCommentable(active.anchorLine, target.lineNumber, commentableLines);
    if (clamped === active.focusLine) return;
    const next: DragState = { ...active, focusLine: clamped };
    dragRef.current = next;
    setDrag(next);
  };

  const submitDraft = (body: string) => {
    if (!draft) return;
    const sideLines = sideLinesBySide[draft.side];
    const excerptLines: string[] = [];
    for (let lineNo = draft.startLine; lineNo <= draft.endLine && excerptLines.length < 3; lineNo += 1) {
      const content = sideLines.get(lineNo);
      if (content !== undefined) excerptLines.push(content);
    }
    onAddComment({
      filePath,
      side: draft.side,
      startLine: draft.startLine,
      endLine: draft.endLine,
      body,
      ...(excerptLines.length > 0 ? { excerpt: excerptLines.join("\n") } : {}),
    });
    setDraft(null);
  };

  const renderAddButton = (hunkIndex: number, target: CommentTarget | undefined, commentableLines: ReadonlySet<number>) => {
    if (!target) return <span aria-hidden="true" />;
    const label = `${labels.addCommentOnLine} ${target.lineNumber}${target.side === "old" ? ` (${labels.removedLine})` : ""}`;
    return (
      <button
        type="button"
        className={styles.lineAdd}
        aria-label={label}
        onMouseDown={event => event.stopPropagation()}
        onClick={event => openDraftForLine(event, hunkIndex, target, commentableLines)}
      >
        <Icon name="plus" size="sm" />
      </button>
    );
  };

  const renderedCommentIds = new Set<string>();
  const renderCommentSlot = (hunkIndex: number, targets: readonly (CommentTarget | undefined)[]) => {
    const rowComments: DiffReviewComment[] = [];
    let rowDraft = false;
    for (const target of targets) {
      if (!target) continue;
      const anchored = commentsByAnchor.get(commentAnchorKey(target.side, target.lineNumber));
      if (anchored) {
        for (const comment of anchored) {
          if (!renderedCommentIds.has(comment.id)) {
            renderedCommentIds.add(comment.id);
            rowComments.push(comment);
          }
        }
      }
      if (draft && draft.hunkIndex === hunkIndex && draft.side === target.side && draft.endLine === target.lineNumber) {
        rowDraft = true;
      }
    }
    if (rowComments.length === 0 && !rowDraft) return null;
    return (
      <div className={styles.inlineCommentSlot}>
        {rowComments.map(comment => (
          <DiffCommentCard
            key={comment.id}
            comment={comment}
            labels={labels}
            locale={locale}
            onEdit={onEditComment}
            onDelete={onDeleteComment}
          />
        ))}
        {rowDraft && draft && (
          <DiffCommentDraftCard
            side={draft.side}
            startLine={draft.startLine}
            endLine={draft.endLine}
            labels={labels}
            locale={locale}
            onSubmit={submitDraft}
            onCancel={() => setDraft(null)}
          />
        )}
      </div>
    );
  };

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
      const commentable = commentableByHunk[index];
      for (const { old, next } of pairs) {
        if (old && next && old !== next) { counterparts.set(old, next); counterparts.set(next, old); }
      }
      return <div className={styles.hunk} key={index}>
        {hunk.head && <div className={styles.hunkHeader} title={hunk.head}>
          {gap > 0 ? `${gap.toLocaleString()} ${labels.unchanged}` : hunk.head}
        </div>}
        {display.split ? pairs.map(({ old, next }, row) => {
          const oldTarget = old ? commentTargetForLine(old, "old") : undefined;
          const nextTarget = next ? commentTargetForLine(next, "next") : undefined;
          const sides = [
            { line: old, peer: next, number: old?.old, target: oldTarget },
            { line: next, peer: old, number: next?.next, target: nextTarget },
          ];
          return <React.Fragment key={row}>
            <div className={styles.pair}>
              {sides.map((side, column) => {
                const set = side.target ? commentable[side.target.side] : commentable.next;
                const selected = isLineInRange(side.target, index, activeRange);
                return <div
                  className={styles.splitLine}
                  data-kind={side.line?.type ?? "gap"}
                  data-selected-range={selected ? "true" : undefined}
                  key={column}
                  onMouseDown={event => handleLineMouseDown(event, index, side.target, set)}
                  onMouseEnter={() => handleLineMouseEnter(index, side.target, set)}
                >
                  {renderAddButton(index, side.target, set)}
                  <span className={styles.lineNumber} aria-hidden="true">{side.number}</span>
                  <code>{side.line && <DiffText line={side.line} counterpart={side.peer} highlight={display.highlight} />}</code>
                </div>;
              })}
            </div>
            {renderCommentSlot(index, [oldTarget, nextTarget])}
          </React.Fragment>;
        }) : hunk.lines.map((line, row) => {
          const target = commentTargetForLine(line);
          const set = target ? commentable[target.side] : commentable.next;
          const selected = isLineInRange(target, index, activeRange);
          return <React.Fragment key={row}>
            <div
              className={styles.unifiedLine}
              data-kind={line.type}
              data-selected-range={selected ? "true" : undefined}
              onMouseDown={event => handleLineMouseDown(event, index, target, set)}
              onMouseEnter={() => handleLineMouseEnter(index, target, set)}
            >
              {renderAddButton(index, target, set)}
              <span className={styles.lineNumber} aria-hidden="true">{line.old}</span>
              <span className={styles.lineNumber} aria-hidden="true">{line.next}</span>
              <span className={styles.marker} aria-hidden="true">{line.type === "add" ? "+" : line.type === "remove" ? "−" : ""}</span>
              <code><DiffText line={line} counterpart={counterparts.get(line)} highlight={display.highlight} /></code>
            </div>
            {renderCommentSlot(index, [target])}
          </React.Fragment>;
        })}
      </div>;
    })}
    {comments.some(comment => !renderedCommentIds.has(comment.id)) && (
      <div className={styles.inlineCommentSlot}>
        {comments.filter(comment => !renderedCommentIds.has(comment.id)).map(comment => (
          <DiffCommentCard
            key={comment.id}
            comment={comment}
            labels={labels}
            locale={locale}
            onEdit={onEditComment}
            onDelete={onDeleteComment}
          />
        ))}
      </div>
    )}
  </div>;
}

function ReviewFile({
  file, open, viewed, toggle, toggleViewed, display, context, query, revision, labels, locale, openFile,
  comments, pendingCount, onAddComment, onEditComment, onDeleteComment, onPatchLoaded,
}: {
  file: UiReviewFile; open: boolean; viewed: boolean; toggle(): void; toggleViewed(): void;
  display: Display; context: Context; query: WorkspaceReviewQuery; revision: number; labels: Labels; locale: string; openFile(): void;
  comments: readonly DiffReviewComment[]; pendingCount: number;
  onAddComment(comment: NewDiffComment): void;
  onEditComment(id: string, body: string): void;
  onDeleteComment(id: string): void;
  onPatchLoaded(filePath: string, hunks: readonly Hunk[]): void;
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
      if (!active) return;
      setLoaded({ query, revision, patch });
      onPatchLoaded(file.path, parsePatch(patch.patch));
    }, () => { if (active) setLoaded({ query, revision, error: true }); });
    return () => { active = false; };
  }, [near, open, loaded, query, revision, port, workspace, actorId, file.path, onPatchLoaded]);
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
      {pendingCount > 0 && <span className={styles.commentBadge} aria-label={`${pendingCount} ${labels.sendComments}`}>{pendingCount}</span>}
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
      : current?.patch ? <PatchView filePath={file.path} patch={current.patch} display={display} labels={labels} locale={locale}
          comments={comments} onAddComment={onAddComment} onEditComment={onEditComment} onDeleteComment={onDeleteComment} />
        : <p role="status" className={styles.status}>{labels.loadingDiff}</p>)}
  </section>;
}

function GitReview({
  context, labels, locale, sendMessage, openFile,
}: {
  context: Context; labels: Labels; locale: string;
  sendMessage?: (text: string) => Promise<void> | void;
  openFile(path: string): void;
}) {
  const { port, workspace, actorId } = context;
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
  const [comments, setComments] = useState<DiffReviewComment[]>(() => readDiffComments(actorId, workspace));
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const previousSideLinesRef = useRef(new Map<string, Record<DiffCommentSide, readonly string[]>>());
  const search = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    writeDiffComments(actorId, workspace, comments);
  }, [actorId, workspace, comments]);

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

  const handlePatchLoaded = useCallback((filePath: string, hunks: readonly Hunk[]) => {
    const nextBySide: Record<DiffCommentSide, readonly string[]> = {
      next: toDenseSideLines(extractPatchSideLines(hunks, "next")),
      old: toDenseSideLines(extractPatchSideLines(hunks, "old")),
    };
    const previous = previousSideLinesRef.current.get(filePath);
    previousSideLinesRef.current.set(filePath, nextBySide);
    if (!previous) return;
    const changed =
      previous.next.length !== nextBySide.next.length ||
      previous.old.length !== nextBySide.old.length ||
      previous.next.some((line, idx) => line !== nextBySide.next[idx]) ||
      previous.old.some((line, idx) => line !== nextBySide.old[idx]);
    if (changed) {
      setComments(current => remapDiffCommentsThroughPatchChange(current, filePath, previous, nextBySide));
    }
  }, []);

  const addComment = useCallback((input: NewDiffComment) => {
    const now = Date.now();
    const comment: DiffReviewComment = {
      id: createCommentId(),
      filePath: input.filePath,
      side: input.side,
      startLine: input.startLine,
      endLine: input.endLine,
      body: input.body,
      ...(input.excerpt !== undefined ? { excerpt: input.excerpt } : {}),
      createdAt: now,
      updatedAt: now,
    };
    setComments(current => [...current, comment]);
    setSendError("");
  }, []);

  const editComment = useCallback((id: string, body: string) => {
    const updatedAt = Date.now();
    setComments(current => current.map(comment => {
      if (comment.id !== id) return comment;
      // Editing a previously sent note makes it unsent so the updated feedback is sent again.
      const { sentAt: _cleared, ...rest } = comment;
      return { ...rest, body, updatedAt };
    }));
  }, []);

  const deleteComment = useCallback((id: string) => {
    setComments(current => current.filter(comment => comment.id !== id));
  }, []);

  const unsentComments = useMemo(() => comments.filter(comment => comment.sentAt === undefined), [comments]);
  const sentCount = comments.length - unsentComments.length;
  const { commentsByFile, pendingByFile } = useMemo(() => {
    const byFile = new Map<string, DiffReviewComment[]>();
    const pending = new Map<string, number>();
    for (const comment of comments) {
      const list = byFile.get(comment.filePath) ?? [];
      list.push(comment);
      byFile.set(comment.filePath, list);
      if (comment.sentAt === undefined) {
        pending.set(comment.filePath, (pending.get(comment.filePath) ?? 0) + 1);
      }
    }
    return { commentsByFile: byFile, pendingByFile: pending };
  }, [comments]);

  async function handleSendComments() {
    if (!sendMessage || unsentComments.length === 0 || sending) return;
    const targetIds = new Set(unsentComments.map(comment => comment.id));
    setSending(true);
    setSendError("");
    try {
      await sendMessage(formatDiffCommentsForAgent(unsentComments, locale));
      const sentAt = Date.now();
      setComments(current => current.map(comment =>
        targetIds.has(comment.id) && comment.sentAt === undefined ? { ...comment, sentAt } : comment,
      ));
    } catch (failure) {
      setSendError(failure instanceof Error && failure.message ? `${labels.sendError} ${failure.message}` : labels.sendError);
    } finally {
      setSending(false);
    }
  }

  function handleClearSent() {
    setComments(current => current.filter(comment => comment.sentAt === undefined));
  }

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
      {sentCount > 0 && (
        <Button tone="quiet" className={styles.sendButton} disabled={sending} onClick={handleClearSent}>
          {labels.clearSent}
        </Button>
      )}
      {unsentComments.length > 0 && (
        <Button
          tone="primary"
          className={styles.sendButton}
          disabled={sending || !sendMessage}
          title={!sendMessage ? labels.sendUnavailable : undefined}
          onClick={() => { void handleSendComments(); }}
        >
          {sending ? labels.sendingComments : `${labels.sendComments} (${unsentComments.length})`}
        </Button>
      )}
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
    {sendError && <p role="alert" className={styles.status}>{sendError}</p>}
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
          labels={labels} locale={locale} display={display} context={context} query={query} revision={revision}
          openFile={() => openFile(file.path)}
          comments={commentsByFile.get(file.path) ?? EMPTY_COMMENTS}
          pendingCount={pendingByFile.get(file.path) ?? 0}
          onAddComment={addComment}
          onEditComment={editComment}
          onDeleteComment={deleteComment}
          onPatchLoaded={handlePatchLoaded} />)}
      </div>
      {showFiles && <aside className={styles.fileList} aria-label={labels.files}>
        {showSearch && <input ref={search} type="search" className={styles.search} aria-label={labels.search}
          placeholder={labels.search} value={filter} onChange={event => setFilter(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape") toggleSearch(); }} />}
        <div className={styles.filesScroll}>
          {[...groups].map(([directory, files]) => <React.Fragment key={directory}>
            {directory && <div className={styles.folder} title={directory}><Icon name="folder" size="sm" /><span>{directory}</span></div>}
            {files.map(file => {
              const pending = pendingByFile.get(file.path) ?? 0;
              return <button className={styles.fileRow} key={file.path} type="button"
                aria-current={file.path === selected ? "true" : undefined} data-viewed={viewed.has(file.path) || undefined}
                data-status={file.status} title={file.path} onClick={() => toggleFile(file.path, true)}>
                <Icon name={viewed.has(file.path) ? "check" : "file"} size="sm" />
                <span className={styles.fileName}>{filename(file.path)}</span>
                {!group && <span className={styles.directory}>{dirname(file.path)}</span>}
                {pending > 0 && <span className={styles.commentBadge}>{pending}</span>}
                <Counts file={file} />
              </button>;
            })}
          </React.Fragment>)}
        </div>
      </aside>}
    </div>
  </section>;
}

function ReviewPanel({ port, ctx }: { port?: UiReviewPort; ctx: UiWorkbenchContext }) {
  const locale = useUiLocale();
  const labels = reviewMessages(locale);
  const actorId = ctx.activeActorId;
  const workspace = ctx.sessions.find(session => session.actorId === actorId)?.workspace;
  if (!port) return <p className={styles.status}>{labels.unavailable}</p>;
  if (!workspace || !actorId) return <p className={styles.status}>{labels.noWorkspace}</p>;
  return <GitReview key={JSON.stringify([actorId, workspace])} context={{ port, workspace, actorId }} labels={labels}
    locale={locale} sendMessage={ctx.sendMessage}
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
