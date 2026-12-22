import { NotebookSettings, shouldRestoreLastNote } from "./notebook-settings.js";
import { inlineRewritesField, isInlineCard, isInlineRewrite, showInlineRewrites } from "./inline-rewrites.js";
import {
  acceptAiEdit,
  aiEditExtension,
  closeAiEdit,
  getAiEditSession,
  openAiEdit,
  setAiEditNotice,
  setAiEditReview,
  startAiEditLoading,
} from "./ai-edit-widget.js";
import { notebookAuthoringControls, refreshAuthoringControls } from "./authoring-controls.js";
import { notebookParagraphKeys, writingBlockAt } from "./writing-blocks.js";
import { moveReviewCheckpoints, reviewChange } from "./review-checkpoint.js";
import { richLivePreview } from "./rich-live-preview.js";
import "katex/dist/katex.min.css";
import React, { useCallback, useDeferredValue, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defaultKeymap, history, historyField, historyKeymap, isolateHistory } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { Compartment, type ChangeDesc, type Text, EditorState, Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { AgentUiPlugin, HostContext } from "@duya/ui";
import { NotebookMarkdown } from "./notebook-markdown.js";
import { DocumentOutline, markdownOutline, type Heading } from "./document-outline.js";
import { Button, ContextMenu, Dialog, Input, MenuItem, MenuSeparator } from "@duya/ui/primitives";
import { TreeView, type TreeItem } from "@duya/ui/workspace";
import { bindFolderVault, changeVaultFile, collectVaultNotes, editorText, findFolderVault, listVaultFolder, renameNoteFilename, upgradeFolderVault, untitledNoteFilename, saveVaultNote, vaultText, type FolderVault, type VaultFile } from "./folder-vault.js";
import type { OpenSessionHandle } from "@duya/plugin/session";
import type { JsonValue } from "@duya-ai/protocol";
import { ArrowDown, ArrowUp, BookOpen, ChevronRight, FileText, Folder, FolderOpen, History, ListChecks, PanelLeft, Pencil, Plus, RefreshCw, Replace, Search, X } from "lucide-react";
import { runWholeDocGardener } from "../engine/local-reflex.js";
import {
  notebookPresentation,
  type GardenerTrackStatus,
  type NotebookSessionProjection,
} from "../presentation.js";
import type { AuditMode, MarginSuggestion, NeuralAuditEvent, NotebookNote, SelectionEditEvent, WritingMemory } from "../protocol.js";
import { resolveNotebookAiModels, useNotebookAiSettings } from "./model-selection.js";
import { notebookModelGrants, type NotebookModelSelection } from "../engine/notebook-model.js";
import { FAST_AUDIT_TIMEOUT_MS, FAST_DEBOUNCE_MS, SLOW_AUDIT_TIMEOUT_MS, canReviewWholeNote } from "../engine/review-policy.js";
import {
  createHotColdZonePlugin,
  correctionHistoryField,
  displayMathField,
  gardenerOrigin,
  livePreviewPlugin,
  revertCorrection,
  rebaseWritingBlock,
  shimmerField,
  type BlockSettlePayload,
  type RevisionRecord,
  type ShimmerSpan,
} from "./cm-live-preview.js";
import { findMatches, noteSearchField, replaceAllMatches, replaceCurrentMatch, setNoteSearch } from "./note-search.js";
import { blockImeRule, recordImeAcceptance } from "../memory/personal-ime.js";
import { findMarkdownProtectedRanges, markdownFrontMatterLength } from "../engine/doc-state-mirror.js";
import { applyBlockEdits } from "../guardrails.js";
import { acceptWritingSuggestion, dismissWritingSuggestion, isWritingSuggestionCoolingDown, promoteWritingPreference, REVIEW_KINDS, type WritingSuggestionKind } from "../memory/writing-profile.js";
import styles from "./notebook.module.css";
import { headingKey, resolveNotebookLink } from "./vault-links.js";
import { readVaultHistory, writeRecentVault, type RecentVault } from "./vault-recent.js";
import {
  loadLocalMemory,
  loadWritingProfile,
  loadPersonalIme,
  loadLocalVault,
  saveLocalMemory,
  saveWritingProfile,
  savePersonalIme,
  saveLocalVault,
} from "./vault-store.js";

interface FastReviewJob {
  readonly view: EditorView;
  readonly docId: string;
  readonly from: number;
  readonly expected: string;
  readonly rev: number;
}

interface HoveredEdit {
  readonly id: string;
  readonly originalText: string;
  readonly replacementText: string;
  readonly x: number;
  readonly y: number;
}

function correctionNeighborhood(content: string, item: ShimmerSpan) {
  const left = content.slice(Math.max(0, item.from - 18), item.from).split("\n").at(-1) ?? "";
  const right = content.slice(item.to, item.to + 18).split("\n")[0];
  return { left: Array.from(left).slice(-9).join(""), right: Array.from(right).slice(0, 9).join("") };
}

function suggestionKey(item: MarginSuggestion): string {
  return JSON.stringify([item.doc_id, item.category ?? item.title, item.anchor ?? item.line_number, item.category ? "" : item.title]);
}

function countNotebookWords(text: string): { chars: number; words: number; readingMinutes: number } {
  const body = text.slice(markdownFrontMatterLength(text));
  const cjk = (body.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? []).length;
  const nonCjk = (body.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, " ")
    .match(/[\p{L}\p{N}_'-]+/gu) ?? []).length;
  const words = cjk + nonCjk;
  const chars = body.replace(/\s+/g, "").length;
  const readingMinutes = words === 0 ? 0 : Math.max(1, Math.ceil(words / 300));
  return { chars, words, readingMinutes };
}

export function NotebookView({ host }: { host: HostContext }) {
  const canChooseFolder = Boolean(host.bridge.chooseDirectory && host.canCreateLocalSessions);
  const [legacy, setLegacy] = useState(!canChooseFolder);
  const [notes, setNotes] = useState<NotebookNote[]>(() => canChooseFolder ? [] : loadLocalVault());
  const [activeNoteId, setActiveNoteId] = useState<string>(() => canChooseFolder ? "" : loadLocalVault()[0]?.id ?? "");
  const [vault, setVault] = useState<FolderVault>();
  const [vaultHistory, setVaultHistory] = useState(readVaultHistory);
  const [vaultChooser, setVaultChooser] = useState(false);
  const [fileMenu, setFileMenu] = useState<{ path: string; x: number; y: number; trigger: HTMLElement }>();
  const [tabMenu, setTabMenu] = useState<{ path: string; x: number; y: number; trigger: HTMLElement }>();
  const [fileOperation, setFileOperation] = useState<{ path: string; action: "rename" | "trash"; title: string }>();
  const [fileOperationError, setFileOperationError] = useState("");
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState("");
  const [quickFiles, setQuickFiles] = useState<VaultFile[]>([]);
  const [quickLoading, setQuickLoading] = useState(false);
  const [quickIndex, setQuickIndex] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);
  const [selectionChars, setSelectionChars] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const autoRestored = useRef(false);
  const [folders, setFolders] = useState<Record<string, VaultFile[]>>({});
  const [expandedFolders, setExpandedFolders] = useState<string[]>([]);
  const [workingFolder, setWorkingFolder] = useState("");
  const [tabs, setTabs] = useState<string[]>([""]);
  const [baseline, setBaseline] = useState<Record<string, string>>({});
  const [vaultError, setVaultError] = useState("");
  const [vaultNotice, setVaultNotice] = useState("");
  const [closeConfirmation, setCloseConfirmation] = useState<string>();
  const editorTabs = useRef(new Map<string, { source: string; state: ReturnType<EditorState["toJSON"]> }>());
  const tabScroll = useRef(new Map<string, number>());
  const tabReadingMode = useRef(new Map<string, boolean>());
  const discardedEditorNote = useRef<string | undefined>(undefined);
  const dirtyRef = useRef(false);
  const [savingPath, setSavingPath] = useState<string>();
  const [failedSaves, setFailedSaves] = useState<ReadonlySet<string>>(() => new Set());
  const [vaultBusy, setVaultBusy] = useState(false);
  const [focusOnOpen, setFocusOnOpen] = useState<string>();
  const [reading, setReading] = useState(false);
  const [outlineLine, setOutlineLine] = useState<number>();
  const [linkedHeading, setLinkedHeading] = useState<{ path: string; heading: string }>();
  const linkedHeadingRef = useRef(linkedHeading);
  linkedHeadingRef.current = linkedHeading;
  const onNotebookLink = useRef<(href: string) => void>(() => {});
  const resolveLinkRef = useRef<(href: string) => (() => void) | null>(() => null);
  const paperScroll = useRef<HTMLDivElement>(null);
  const previewBody = useRef<HTMLElement>(null);
  const selection = useRef(0);
  const vaultScope = useRef<FolderVault | undefined>(undefined);
  const actionBusy = useRef(false);
  const treeRef = useRef<HTMLDivElement>(null);
  const zh = host.locale.toLowerCase().startsWith("zh");
  const modKey = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl+";
  const [memory, setMemory] = useState<WritingMemory>(() => loadLocalMemory());
  const [vaultOpen, setVaultOpen] = useState(true);
  const [profile] = useState(() => ({ current: loadWritingProfile() }));
  const [personalIme] = useState(() => ({ current: loadPersonalIme() }));
  const [showMoreSuggestions, setShowMoreSuggestions] = useState(false);
  const [modelState, setModelState] = useState<"off" | "connecting" | "ready" | "unavailable">("off");
  const modelStateRef = useRef(modelState);
  modelStateRef.current = modelState;
  const [needsModelChoice, setNeedsModelChoice] = useState(false);
  const [modelRetry, setModelRetry] = useState(0);
  const [draftingDirective, setDraftingDirective] = useState(false);
  const [marginOpen, setMarginOpen] = useState(false);
  const marginButton = useRef<HTMLButtonElement>(null);
  const [lastReviewedRevision, setLastReviewedRevision] = useState<number>();
  const [trackStatus, setTrackStatus] = useState<GardenerTrackStatus>("idle");
  const [marginSuggestions, setMarginSuggestions] = useState<MarginSuggestion[]>([]);
  const [hoveredEdit, setHoveredEdit] = useState<HoveredEdit | null>(null);
  const [corrections, setCorrections] = useState<readonly ShimmerSpan[]>([]);
  const [correctionsOpen, setCorrectionsOpen] = useState(false);
  const correctionsButton = useRef<HTMLButtonElement>(null);

  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeLocaleCompartment = useRef(new Compartment());
  const selectionAiRef = useRef<(mode: "polish" | "tighten" | "proofread" | "clarify", from: number, to: number) => void>(() => {});
  const selectionEditSubmitRef = useRef<(from: number, to: number, selectedText: string, instruction: string) => void>(() => {});
  const selectionEditCancelRef = useRef<(requestId: string) => void>(() => {});
  const pendingSelectionEditRef = useRef<{ event: SelectionEditEvent; timeout: ReturnType<typeof setTimeout> } | null>(null);
  const hoverHideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const revHistoryRef = useRef<RevisionRecord[]>([]);
  const pendingAudits = useRef(new Map<NeuralAuditEvent["tier"], { event: NeuralAuditEvent; timeout: ReturnType<typeof setTimeout> }>());
  const fastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const fastQueue = useRef<FastReviewJob[]>([]);
  const flushFastQueue = useRef<() => void>(() => {});
  const revision = useRef(0);
  const fastCheckpoints = useRef(new Map<number, string>());
  const lastSlowSnapshot = useRef("");
  const dismissed = useRef(new Set<string>());
  const userLockedBlocksRef = useRef<Set<string>>(new Set());
  const memoryRef = useRef<WritingMemory>(memory);
  memoryRef.current = memory;

  const sessionClient = useMemo(
    () => host.sessions.withPresentation(notebookPresentation),
    [host.sessions],
  );
  const handleRef = useRef<OpenSessionHandle<NotebookSessionProjection> | null>(null);
  const [modelBinding, setModelBinding] = useState<{ config: NonNullable<HostContext["config"]>; version: string; selection: NotebookModelSelection }>();
  const modelActors = useRef(new WeakMap<typeof sessionClient, Map<string, string>>());
  const activeModelRoutes = useRef<NotebookModelSelection | undefined>(undefined);

  const activeNote = useMemo(
    () => notes.find((n) => n.id === activeNoteId) ?? (legacy ? notes[0] : undefined),
    [notes, activeNoteId, legacy],
  );

  const deferredSource = useDeferredValue(activeNote?.content ?? "");
  const outline = useMemo(() => markdownOutline(deferredSource), [deferredSource]);
  const updateOutline = () => {
    const viewport = paperScroll.current;
    if (!viewport) return;
    const screenTop = viewport.getBoundingClientRect().top + 50;
    let line = outline[0]?.line;
    if (reading) {
      const visibleHeadings = Array.from(previewBody.current?.querySelectorAll("h1,h2,h3,h4,h5,h6") ?? []);
      for (const [index, node] of visibleHeadings.entries()) {
        if (node.getBoundingClientRect().top > screenTop) break;
        line = outline[index]?.line ?? line;
      }
    } else if (viewRef.current) {
      const view = viewRef.current;
      const docTop = view.documentTop;
      const pos = view.lineBlockAtHeight(Math.max(0, screenTop - docTop)).from;
      const currentLine = view.state.doc.lineAt(pos).number;
      line = outline.findLast(heading => heading.line <= currentLine)?.line ?? line;
    }
    setOutlineLine(line);
  };

  const jumpToHeading = (heading: Heading, index: number) => {
    setOutlineLine(heading.line);
    if (reading) {
      previewBody.current?.querySelectorAll("h1,h2,h3,h4,h5,h6")[index]?.scrollIntoView({ block: "start" });
    } else {
      const view = viewRef.current;
      if (!view || heading.line > view.state.doc.lines) return;
      view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(heading.line).from, { y: "start", yMargin: 28 }) });
    }
  };

  // The legacy browser vault is separate from disk-backed folder workspaces.
  useEffect(() => {
    if (legacy) saveLocalVault(notes);
  }, [legacy, notes]);

  useEffect(() => {
    saveLocalMemory(memory);
  }, [memory]);

  function feedbackTarget(item: MarginSuggestion) {
    if (!item.feedback_key || !item.category || ![...REVIEW_KINDS, "inline_draft"].includes(item.category)) return;
    return { kind: item.category as WritingSuggestionKind, feedback_key: item.feedback_key };
  }

  const cancelAudits = useCallback((tier?: NeuralAuditEvent["tier"]) => {
    if (!tier || tier === "fast") {
      clearTimeout(fastTimer.current);
      fastTimer.current = undefined;
      if (!tier) fastQueue.current = [];
    }
    for (const [kind, { event, timeout }] of pendingAudits.current) {
      if (tier && tier !== kind) continue;
      clearTimeout(timeout);
      void handleRef.current?.send({ type: "editor.cancel_audit", request_id: event.request_id }).catch(() => {});
      pendingAudits.current.delete(kind);
    }
    if (!tier || tier === "slow") setDraftingDirective(false);
    setTrackStatus(pendingAudits.current.has("slow") ? "slow_track" : pendingAudits.current.has("fast") ? "fast_track" : "idle");
    if (!tier && pendingSelectionEditRef.current) {
      const pending = pendingSelectionEditRef.current;
      clearTimeout(pending.timeout);
      pendingSelectionEditRef.current = null;
      void handleRef.current?.send({ type: "editor.cancel_selection_edit", request_id: pending.event.request_id }).catch(() => {});
      if (viewRef.current) closeAiEdit(viewRef.current, false);
    }
    if (tier === "fast") flushFastQueue.current();
  }, []);

  const addSuggestions = useCallback((incoming: readonly MarginSuggestion[]) => {
    const visible = incoming.filter(item => {
      const target = feedbackTarget(item);
      return !dismissed.current.has(suggestionKey(item)) && (!target || !isWritingSuggestionCoolingDown(profile.current, target, Date.now()));
    });
    if (visible.length === 0) return;
    setMarginSuggestions(previous => {
      const next = new Map(previous.map(item => [suggestionKey(item), item]));
      for (const item of visible) next.set(suggestionKey(item), item);
      return [...next.values()].sort((a, b) => (b.score ?? 0.5) - (a.score ?? 0.5)).slice(0, 20);
    });
  }, []);

  const afterComposition = useCallback((view: EditorView, task: () => void) => {
    const expires = Date.now() + 8_000;
    const attempt = () => {
      if (view !== viewRef.current || Date.now() > expires) return;
      if (view.composing || view.compositionStarted) { setTimeout(attempt, 80); return; }
      task();
    };
    // Never dispatch in the middle of a CodeMirror update or an IME composition.
    queueMicrotask(attempt);
  }, []);

  const noteId = activeNote?.id;
  const modelPickerConfig = host.canCreateLocalSessions ? host.config : undefined;
  const ai = useNotebookAiSettings();
  const modelSelection = modelBinding && modelBinding.config === modelPickerConfig && modelBinding.version === ai.version
    ? modelBinding.selection : undefined;
  const modelEnabled = Boolean(noteId && ai.enabled && modelSelection);
  useEffect(() => {
    setModelBinding(undefined);
    setMarginSuggestions([]);
    setNeedsModelChoice(false);
    if (!modelPickerConfig || !ai.enabled || !noteId) return;
    let live = true;
    void resolveNotebookAiModels(modelPickerConfig, () => live).then(selection => {
      if (!live) return;
      if (selection) {
        setModelBinding({ config: modelPickerConfig, version: ai.version, selection });
        setNeedsModelChoice(false);
      } else {
        setNeedsModelChoice(true);
      }
    }).catch(() => { /* Local editing is still available. */ });
    return () => { live = false; };
  }, [modelPickerConfig, Boolean(noteId), ai.enabled, ai.version]);
  const noteTitle = useRef("");
  noteTitle.current = activeNote?.title ?? "";

  useEffect(() => {
    if (!modelEnabled || !noteId) {
      setModelState("off");
      return;
    }
    let disposed = false;
    let close: (() => Promise<void>) | undefined;
    let unsubscribe: (() => void) | undefined;
    setModelState("connecting");
    void (async () => {
      const sessions = await sessionClient.listSessionSummaries();
      if (disposed) return;
      const key = JSON.stringify(modelSelection ?? null);
      let actors = modelActors.current.get(sessionClient);
      if (!actors) { actors = new Map<string, string>(); modelActors.current.set(sessionClient, actors); }
      const previousActor = actors.get(key);
      const assistTitle = "Notebook writing assistance (inline review v3)";
      const existing = sessions.find(s => s.protocol === "duya.notebook/v1" &&
        s.title === assistTitle && (s.actorId === previousActor || !modelSelection) &&
        !["STOPPING", "FAILED", "TERMINATED"].includes(s.status));
      const actorId = existing?.actorId ?? (host.canCreateLocalSessions ? (await sessionClient.createSession({
        harnessSpec: { type: "template", name: "duya-notebook" },
        protocol: "duya.notebook/v1",
        grants: notebookModelGrants(modelSelection),
        metadata: { title: assistTitle },
        idempotencyKey: `notebook-model:${crypto.randomUUID()}`,
      })).actor_id : undefined);
      if (actorId && !disposed) actors.set(key, actorId);
      if (disposed) return;
      if (!actorId) { setModelState("unavailable"); return; }
      const handle = await sessionClient.openSession(actorId);
      if (disposed) { void handle.close().catch(() => {}); return; }
      activeModelRoutes.current = modelSelection;
      handleRef.current = handle;
      close = () => handle.close();
      setModelState("ready");
      unsubscribe = handle.store.subscribe(() => {
        const snapshot = handle.store.getSnapshot();
        for (const result of snapshot.selectionEditResults ?? []) {
          const pending = pendingSelectionEditRef.current;
          if (!pending || pending.event.request_id !== result.request_id) continue;
          clearTimeout(pending.timeout);
          pendingSelectionEditRef.current = null;
          const view = viewRef.current;
          if (!view || pending.event.doc_id !== noteId) continue;
          if (result.unavailable || result.error || result.replacement === undefined) {
            if (result.unavailable) setModelState("unavailable");
            setAiEditNotice(
              view,
              result.request_id,
              result.error || (zh ? "AI 编辑暂时不可用，请重试。" : "AI edit is temporarily unavailable. Please try again."),
              true,
            );
          } else if (result.replacement === pending.event.selected_text) {
            setAiEditNotice(
              view,
              result.request_id,
              result.summary || (zh ? "选中内容无需修改。" : "No changes needed."),
              false,
            );
          } else {
            setAiEditReview(
              view,
              result.request_id,
              result.replacement,
              result.summary || (zh ? "已完成 AI 编辑。" : "AI edit ready."),
            );
          }
        }
        for (const result of snapshot.auditResults) {
          const entry = [...pendingAudits.current.values()].find(item => item.event.request_id === result.request_id);
          if (!entry) continue;
          const { event, timeout } = entry;
          clearTimeout(timeout);
          pendingAudits.current.delete(event.tier);
          if (event.tier === "fast") {
            if (result.unavailable) fastQueue.current = [];
            else flushFastQueue.current();
          } else {
            setDraftingDirective(false);
          }
          setTrackStatus(pendingAudits.current.has("slow") ? "slow_track" : pendingAudits.current.has("fast") ? "fast_track" : "idle");
          const view = viewRef.current;
          if (!view || event.doc_id !== noteId) continue;
          setModelState(result.unavailable ? "unavailable" : "ready");
          if (event.tier === "slow") {
            afterComposition(view, () => {
              if (disposed || handleRef.current !== handle || revision.current !== event.rev ||
                  view.state.doc.toString() !== event.snapshot) return;
              if (!result.unavailable) {
                lastSlowSnapshot.current = event.snapshot;
                setLastReviewedRevision(event.rev);
              }
              addSuggestions(result.suggestions.flatMap(item => {
                if (item.doc_id !== noteId || item.base_rev !== event.rev || (!item.patch && !item.draft) ||
                    item.line_number < 1 || item.line_number > view.state.doc.lines) return [];
                const line = view.state.doc.line(item.line_number);
                return [{ ...item, anchor: line.text, ...(item.patch && { patch: { ...item.patch, tier: "L2_MARGIN" as const } }) }];
              }));
            });
            continue;
          }
          afterComposition(view, () => {
            if (disposed || handleRef.current !== handle) return;
            const lines = event.snapshot.split("\n");
            const expected = lines.slice(event.line - 1, event.line_end ?? event.line).join("\n");
            const from = lines.slice(0, event.line - 1).reduce((offset, line) => offset + line.length + 1, 0);
            const block = rebaseWritingBlock(view.state, from, expected, event.rev, revision.current, revHistoryRef.current, true);
            if (!block || userLockedBlocksRef.current.has(`line-${block.firstLine}`)) return;
            if (!result.unavailable) fastCheckpoints.current.set(block.from, expected);
            const patch = result.patch;
            const id = `line-${block.firstLine}`;
            const rev = revision.current;
            if (patch && patch.doc_id === noteId && patch.base_rev === event.rev && patch.block_id === `line-${event.line}`) {
              addSuggestions([{
                suggestion_id: patch.patch_id, doc_id: noteId, base_rev: rev, block_id: id,
                line_number: block.firstLine, line_end: block.lastLine, title: patch.edits[0].expected_text,
                note: patch.note || patch.edits[0].replacement, anchor: expected, category: patch.edits[0].category,
                patch: { ...patch, block_id: id, base_rev: rev, tier: "L2_MARGIN" },
              }]);
            }
            addSuggestions(result.suggestions.filter(item => item.doc_id === noteId && item.base_rev === event.rev &&
              item.anchor === expected && item.block_id === `line-${event.line}`).map(item => ({
                ...item, base_rev: rev, line_number: block.firstLine, line_end: block.lastLine, block_id: id,
                ...(item.patch && { patch: { ...item.patch, block_id: id, base_rev: rev } }),
              })));
          });
        }
      });
    })().catch(() => { if (!disposed) setModelState("unavailable"); });

    return () => {
      disposed = true;
      cancelAudits();
      handleRef.current = null;
      activeModelRoutes.current = undefined;
      unsubscribe?.();
      void close?.().catch(() => {});
    };
  }, [modelEnabled, noteId, modelSelection, modelRetry, sessionClient, host.canCreateLocalSessions, addSuggestions, cancelAudits, afterComposition]);

  const requestAudit = useCallback((
    tier: NeuralAuditEvent["tier"],
    docId: string,
    line: number,
    lineEnd = line,
    options?: { mode?: AuditMode; selection?: { from: number; to: number }; drafting?: boolean },
  ) => {
    const view = viewRef.current;
    const handle = handleRef.current;
    if (!view || !handle || !crypto.randomUUID || view.composing || view.compositionStarted) return;
    const snapshot = view.state.doc.toString();
    if (snapshot.length > 120_000) return;
    const explicitMode = options?.mode && options.mode !== "ambient" ? options.mode : undefined;
    const targetText = tier === "fast" ? snapshot.split("\n").slice(line - 1, lineEnd).join("\n") : "";
    const checkpointText = tier === "fast" ? fastCheckpoints.current.get(view.state.doc.line(line).from) ?? "" : "";
    if (tier === "fast" && !explicitMode && targetText === checkpointText) return;
    const change = reviewChange(checkpointText, targetText);
    const event: NeuralAuditEvent = {
      type: "editor.audit",
      request_id: crypto.randomUUID(),
      tier,
      ...(explicitMode && { mode: explicitMode }),
      ...(activeModelRoutes.current && { model_profile: activeModelRoutes.current[tier] }),
      doc_id: docId,
      rev: revision.current,
      title: noteTitle.current.slice(0, 240),
      snapshot,
      ...(tier === "fast" && !options?.selection && { changed_text: change.inserted, removed_text: change.removed, change_from: change.from }),
      ...(options?.selection && { selection: options.selection }),
      line,
      ...(lineEnd === line ? {} : { line_end: lineEnd }),
      protected_terms: memoryRef.current.protected_terms.filter(term => term.length <= 160 && snapshot.includes(term)).slice(-120),
      preferred_review_kinds: profile.current.promoted.slice(),
    };
    const previous = pendingAudits.current.get(tier);
    if (previous) {
      clearTimeout(previous.timeout);
      void handle.send({ type: "editor.cancel_audit", request_id: previous.event.request_id }).catch(() => {});
    }
    const fail = () => {
      const pending = pendingAudits.current.get(tier);
      if (pending?.event !== event) return;
      clearTimeout(pending.timeout);
      void handle.send({ type: "editor.cancel_audit", request_id: event.request_id }).catch(() => {});
      pendingAudits.current.delete(tier);
      if (tier === "fast") fastQueue.current = [];
      else setDraftingDirective(false);
      setModelState("unavailable");
      setTrackStatus(pendingAudits.current.has("slow") ? "slow_track" : pendingAudits.current.has("fast") ? "fast_track" : "idle");
    };
    if (tier === "slow") setDraftingDirective(Boolean(options?.drafting));
    pendingAudits.current.set(tier, { event, timeout: setTimeout(fail, tier === "fast" ? FAST_AUDIT_TIMEOUT_MS : SLOW_AUDIT_TIMEOUT_MS) });
    setTrackStatus(tier === "fast" ? "fast_track" : "slow_track");
    void handle.send(event as unknown as JsonValue).catch(fail);
    return true;
  }, []);

  flushFastQueue.current = () => {
    if (fastTimer.current || pendingAudits.current.has("fast") || !handleRef.current || !fastQueue.current.length) return;
    fastTimer.current = setTimeout(() => {
      fastTimer.current = undefined;
      const view = viewRef.current;
      if (!view || !handleRef.current) return;
      if (view.composing || view.compositionStarted) { flushFastQueue.current(); return; }
      while (fastQueue.current.length) {
        const item = fastQueue.current.shift()!;
        if (view !== item.view) continue;
        const block = rebaseWritingBlock(view.state, item.from, item.expected, item.rev, revision.current, revHistoryRef.current, true);
        if (block && !userLockedBlocksRef.current.has(`line-${block.firstLine}`) &&
            requestAudit("fast", item.docId, block.firstLine, block.lastLine)) return;
      }
    }, FAST_DEBOUNCE_MS);
  };

  const queueFastReview = useCallback((payload: BlockSettlePayload, docId: string) => {
    const view = viewRef.current;
    if (!view) return;
    afterComposition(view, () => {
      const block = rebaseWritingBlock(view.state, payload.blockStartPos, payload.targetText, payload.rev,
        revision.current, revHistoryRef.current, true);
      const blockId = block && `line-${block.firstLine}`;
      if (!block || !blockId || userLockedBlocksRef.current.has(blockId)) return;
      if (!handleRef.current) return;
      const target = payload.targetText;
      // Trigger an inline draft immediately when a //ai or ?? directive settles.
      if (/^\s*(?:\/\/ai|\?\?)\s+\S/.test(target) &&
          !findMarkdownProtectedRanges(view.state.doc.toString()).some(range => range.from < block.to && range.to > block.from) &&
          canReviewWholeNote(view.state.doc.toString())) {
        requestAudit("slow", docId, block.firstLine, block.firstLine, { drafting: true });
        return;
      }
      const rev = revision.current;
      // A burst of completed blocks must not cancel the prior request while the author keeps typing.
      const queued = fastQueue.current.filter(item => item.view === view && (item.from !== block.from || item.expected !== target));
      fastQueue.current = [...queued.slice(-5), { view, docId, from: block.from, expected: target, rev }];
      flushFastQueue.current();
    });
  }, [afterComposition, requestAudit]);

  const runSlowTrackOrLocal = useCallback((docId: string, manual = false) => {
    const view = viewRef.current;
    if (!view) return;
    const capturedRev = revision.current;
    afterComposition(view, () => {
      if (capturedRev !== revision.current) return;
      const text = view.state.doc.toString();
      const shouldReview = canReviewWholeNote(text) && (manual || (lastSlowSnapshot.current !== text && /(?:^|\n)\s*(?:\/\/ai|\?\?)\s+\S/.test(text)));
      if (modelStateRef.current === "ready" && handleRef.current) {
        if (shouldReview) requestAudit("slow", docId, 1);
        return;
      }
      addSuggestions(runWholeDocGardener(docId, revision.current, text).map(item => ({
        ...item, anchor: view.state.doc.line(item.line_number).text, category: item.suggestion_id.split("-")[1],
      })));
      if (shouldReview) requestAudit("slow", docId, 1);
    });
  }, [requestAudit, addSuggestions, afterComposition]);

  // Mount CodeMirror 6 instance per active note
  useEffect(() => {
    const container = editorContainerRef.current;
    if (!container || !activeNote) return;

    revHistoryRef.current = [];
    userLockedBlocksRef.current.clear();
    revision.current = 0;
    fastCheckpoints.current.clear();
    lastSlowSnapshot.current = activeNote.content;
    setHoveredEdit(null);
    setCorrectionsOpen(false);
    setMarginOpen(false);
    setSearchOpen(false);
    setSelectionChars(0);
    setLastReviewedRevision(undefined);
    setOutlineLine(undefined);
    setMarginSuggestions([]);

    const noteId = activeNote.id;
    discardedEditorNote.current = undefined;

    const zonePlugin = createHotColdZonePlugin({
      onRevisionChange(rev: number, changes: ChangeDesc, isGardener: boolean, previousDoc: Text) {
        revision.current = rev;
        if (!isGardener) cancelAudits("slow");
        const currentState = viewRef.current?.state;
        if (currentState) fastCheckpoints.current = moveReviewCheckpoints(previousDoc, currentState, changes, fastCheckpoints.current, !isGardener);
        setMarginSuggestions(previous => previous.flatMap(item => {
          if (item.base_rev === rev) return [item];
          // A sparse correction can survive edits to other paragraphs; a whole-note review cannot.
          if (!currentState || item.base_rev !== rev - 1 || !item.patch || !item.anchor || item.patch.patch_id.startsWith("semantic-") ||
              item.line_number < 1 || item.line_number > previousDoc.lines) return [];
          const from = previousDoc.line(item.line_number).from;
          const block = rebaseWritingBlock(currentState, from, item.anchor, rev - 1, rev, [{ rev, changes }]);
          if (!block) return [];
          const id = `line-${block.firstLine}`;
          return [{ ...item, base_rev: rev, line_number: block.firstLine, line_end: block.lastLine, block_id: id,
            patch: { ...item.patch, block_id: id, base_rev: rev } }];
        }));
        revHistoryRef.current = [...revHistoryRef.current.slice(-49), { rev, changes }];
        const currentDoc = viewRef.current?.state.doc.toString();
        if (currentDoc !== undefined) {
          setNotes((prev) =>
            prev.map((n) =>
              n.id === noteId
                ? { ...n, content: currentDoc, rev, updatedAt: new Date().toISOString() }
                : n,
            ),
          );
        }
      },
      onBlockSettled(payload) {
        queueFastReview(payload, noteId);
      },
      onDocIdle() {
        runSlowTrackOrLocal(noteId);
      },
      onCursorEnterBlock(blockId) {
        setHoveredEdit(null);
        const pending = pendingAudits.current.get("fast");
        const view = viewRef.current;
        const line = Number(blockId.slice("line-".length));
        if (!pending || !view) return;
        const event = pending.event;
        const lines = event.snapshot.split("\n");
        const from = lines.slice(0, event.line - 1).reduce((offset, text) => offset + text.length + 1, 0);
        const source = lines.slice(event.line - 1, event.line_end ?? event.line).join("\n");
        const block = rebaseWritingBlock(view.state, from, source, event.rev, revision.current, revHistoryRef.current, true);
        if (!block || (line >= block.firstLine && line <= block.lastLine)) cancelAudits("fast");
      },
    });

    const extensions = [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        notebookParagraphKeys,
        markdown({ base: markdownLanguage }),
        EditorView.lineWrapping,
        EditorView.domEventHandlers({
          mousedown(event) {
            if (event.button !== 0 || (!event.ctrlKey && !event.metaKey) || event.altKey ||
                !(event.target instanceof HTMLElement)) return false;
            const href = event.target.closest<HTMLElement>("[data-notebook-link]")?.dataset.notebookLink;
            if (!href) return false;
            event.preventDefault();
            onNotebookLink.current(href);
            return true;
          },
        }),
        shimmerField,
        inlineRewritesField,
        noteSearchField,
        correctionHistoryField,
        EditorView.updateListener.of(update => {
          const previous = update.startState.field(correctionHistoryField);
          const next = update.state.field(correctionHistoryField);
          if (previous !== next) setCorrections(next);
          if (update.selectionSet || update.docChanged) {
            const sel = update.state.selection.main;
            const len = sel.empty ? 0 : update.state.sliceDoc(sel.from, sel.to).replace(/\s+/g, "").length;
            setSelectionChars(prev => (prev === len ? prev : len));
          }
        }),
        displayMathField,
        livePreviewPlugin,
        themeLocaleCompartment.current.of([
          richLivePreview(host.theme, zh, href => resolveLinkRef.current(href)),
          aiEditExtension({
            zh,
            onSubmit: (from, to, selectedText, instruction) => selectionEditSubmitRef.current(from, to, selectedText, instruction),
            onCancelLoading: requestId => selectionEditCancelRef.current(requestId),
          }),
          notebookAuthoringControls(zh, {
            ai: {
              ready: () => modelStateRef.current === "ready" && Boolean(handleRef.current),
              run: (mode, from, to) => selectionAiRef.current(mode, from, to),
              openEdit: (from, to) => {
                const current = viewRef.current;
                if (current) openAiEdit(current, from, to);
              },
            },
          }),
        ]),
        zonePlugin,
    ];
    const cached = editorTabs.current.get(noteId);
    const state = cached?.source === activeNote.content
      ? EditorState.fromJSON(cached.state, { extensions }, { history: historyField, corrections: correctionHistoryField })
      : EditorState.create({ doc: activeNote.content, extensions });

    const view = new EditorView({ state, parent: container });
    setCorrections(state.field(correctionHistoryField));
    const scroll = requestAnimationFrame(() => {
      if (viewRef.current === view && paperScroll.current) paperScroll.current.scrollTop = tabScroll.current.get(noteId) ?? 0;
    });
    viewRef.current = view;

    const handleMouseOver = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const shimmerEl = target?.closest?.(".duya-gardener-shimmer") as HTMLElement | null;
      if (!shimmerEl) return;
      clearTimeout(hoverHideTimer.current);
      const id = shimmerEl.dataset.correctionId;
      const originalText = shimmerEl.dataset.orig;
      const replacementText = shimmerEl.dataset.repl;
      if (!id || originalText === undefined || replacementText === undefined) {
        return;
      }
      const rect = shimmerEl.getBoundingClientRect();
      setHoveredEdit({
        id,
        originalText,
        replacementText,
        x: Math.max(8, Math.min(rect.left, window.innerWidth - 280)),
        y: Math.max(8, rect.top - 36),
      });
    };

    const handleMouseOut = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest?.(".duya-gardener-shimmer")) return;
      const related = e.relatedTarget as HTMLElement | null;
      if (related?.closest?.(".duya-gardener-shimmer") || related?.closest?.("[data-notebook-revert-pill]")) return;
      clearTimeout(hoverHideTimer.current);
      hoverHideTimer.current = setTimeout(() => setHoveredEdit(null), 160);
    };

    container.addEventListener("mouseover", handleMouseOver);
    container.addEventListener("mouseout", handleMouseOut);

    return () => {
      cancelAnimationFrame(scroll);
      clearTimeout(hoverHideTimer.current);
      // Keep cursor and undo history when switching open tabs, but never when reopening a changed file.
      if (discardedEditorNote.current !== noteId) editorTabs.current.set(noteId, {
        source: view.state.doc.toString(), state: view.state.toJSON({ history: historyField, corrections: correctionHistoryField }),
      });
      cancelAudits();
      container.removeEventListener("mouseover", handleMouseOver);
      container.removeEventListener("mouseout", handleMouseOut);
      view.destroy();
      viewRef.current = null;
    };
    // Re-create editor only when switching notes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNote?.id]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.selection.main.empty) return;
    queueMicrotask(() => {
      if (viewRef.current === view) view.dispatch({ effects: refreshAuthoringControls.of(true) });
    });
  }, [modelState]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeLocaleCompartment.current.reconfigure([
        richLivePreview(host.theme, zh, href => resolveLinkRef.current(href)),
        aiEditExtension({
          zh,
          onSubmit: (from, to, selectedText, instruction) => selectionEditSubmitRef.current(from, to, selectedText, instruction),
          onCancelLoading: requestId => selectionEditCancelRef.current(requestId),
        }),
        notebookAuthoringControls(zh, {
          ai: {
            ready: () => modelStateRef.current === "ready" && Boolean(handleRef.current),
            run: (mode, from, to) => selectionAiRef.current(mode, from, to),
            openEdit: (from, to) => {
              const current = viewRef.current;
              if (current) openAiEdit(current, from, to);
            },
          },
        }),
      ]),
    });
  }, [host.theme, zh]);

  useEffect(() => {
    if (!activeNote?.id) return;
    const frame = requestAnimationFrame(() => updateOutline());
    return () => cancelAnimationFrame(frame);
    // Recompute active heading highlight when switching notes or toggling reading preview.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNote?.id, reading]);

  const restoreCorrection = (id: string) => {
    const view = viewRef.current;
    if (!view) return;
    const item = revertCorrection(view, id);
    if (!item) return;
    // The source offset is mapped through intervening edits; a stored line number is not.
    userLockedBlocksRef.current.add(`line-${view.state.doc.lineAt(item.from).number}`);
    const before = item.originalText;
    const after = item.replacementText;
    // Learning an IME pair is separate from undoing punctuation or markup.
    if (/^\p{Script=Han}{2,24}$/u.test(before) && /^\p{Script=Han}{2,24}$/u.test(after)) {
      personalIme.current = blockImeRule(personalIme.current, before);
      savePersonalIme(personalIme.current);
      setMemory(prev => ({
        protected_terms: [...new Set([...prev.protected_terms, before])].slice(-120),
        reverted_pairs: [...prev.reverted_pairs.slice(-119), {
          original_text: before, ai_text: after, count: 1, last_seen_at: new Date().toISOString(),
        }],
      }));
    }
    setHoveredEdit(null);
    if (!view.state.field(correctionHistoryField).length) {
      setCorrectionsOpen(false);
      // The clicked history control is about to be removed.
      view.focus();
    }
  };

  const handleRevertHovered = () => {
    if (hoveredEdit) restoreCorrection(hoveredEdit.id);
  };

  const cleanEditorText = useMemo(() => Object.fromEntries(Object.entries(baseline)
    .map(([path, source]) => [path, editorText(source)])), [baseline]);
  const dirtyPaths = useMemo(() => new Set(legacy ? [] : notes.filter(note =>
    cleanEditorText[note.id] !== undefined && cleanEditorText[note.id] !== note.content).map(note => note.id)),
    [notes, cleanEditorText, legacy]);
  const dirty = dirtyPaths.size > 0;
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);

  const mountVault = async (target: FolderVault, rememberedVault?: RecentVault, live = () => true) => {
    const restoreNote = shouldRestoreLastNote();
    const recentNote = restoreNote ? rememberedVault?.note : undefined;
    const entries = await listVaultFolder(sessionClient, target, "");
    if (!live()) return;
    // Opening a folder is asynchronous; never discard edits made while it was loading.
    if (dirtyRef.current) {
      setVaultError(zh ? "切换笔记库前，请先保存打开的笔记。" : "Save open notes before switching vaults.");
      return;
    }
    let restored: NotebookNote | undefined;
    let diskSource: string | undefined;
    const restoredFolders: Record<string, VaultFile[]> = { "": entries };
    const restoredParents: string[] = [];
    if (recentNote) {
      try {
        diskSource = await sessionClient.readWorkspaceFile(target.actorId, recentNote);
        restored = { id: recentNote, path: recentNote, content: editorText(diskSource),
          title: recentNote.split("/").at(-1)!.replace(/\.md$/i, ""), rev: 0, updatedAt: new Date().toISOString() };
      } catch {
        if (live()) setVaultError(zh ? "上次的笔记已移动或无法读取，笔记库仍可使用。" : "The last note moved or could not be read. The vault is still open.");
      }
    }
    if (restored) {
      let parent = "";
      for (const segment of restored.path.split("/").slice(0, -1)) {
        const child = parent ? `${parent}/${segment}` : segment;
        if (!restoredFolders[parent]?.some(item => item.kind === "dir" && item.path === child)) break;
        try {
          restoredFolders[child] = await listVaultFolder(sessionClient, target, child);
          restoredParents.push(child);
          parent = child;
        } catch { break; }
      }
    }
    if (dirtyRef.current) {
      setVaultError(zh ? "切换笔记库前，请先保存打开的笔记。" : "Save open notes before switching vaults.");
      return;
    }
    if (!live()) return;
    selection.current++;
    vaultScope.current = target;
    setLegacy(false);
    setVault(target);
    setFolders(restoredFolders);
    setExpandedFolders(restoredParents);
    setWorkingFolder(restoredParents.at(-1) ?? "");
    setTabs([restored?.id ?? ""]);
    discardedEditorNote.current = activeNoteId;
    editorTabs.current.clear();
    tabScroll.current.clear();
    tabReadingMode.current.clear();
    setNotes(restored ? [restored] : []);
    setBaseline(restored && diskSource !== undefined ? { [restored.id]: diskSource } : {});
    setFailedSaves(new Set());
    setVaultNotice("");
    setCloseConfirmation(undefined);
    setActiveNoteId(restored?.id ?? "");
    setLinkedHeading(undefined);
    // Reset the editor view; the Notebook AI setting applies across vaults.
    setReading(false);
    const nextRecent = restored?.path ?? (!restoreNote ? rememberedVault?.note : undefined);
    const remembered = { folder: target.path, ...(nextRecent && { note: nextRecent }) };
    setVaultHistory(writeRecentVault(remembered));
  };

  const openVault = async (resume?: RecentVault, live = () => true) => {
    if ((!resume && !host.bridge.chooseDirectory) || actionBusy.current) return;
    if (dirtyRef.current) { setVaultError(zh ? "切换笔记库前，请先保存打开的笔记。" : "Save open notes before switching vaults."); return; }
    actionBusy.current = true;
    setVaultBusy(true);
    setVaultError("");
    try {
      const path = resume?.folder ?? await host.bridge.chooseDirectory?.();
      if (!live() || !path || path === vault?.path) return;
      // A remembered path is not authorization. Only the native picker may bind a new folder.
      const target = resume ? await findFolderVault(sessionClient, path) : await bindFolderVault(host, sessionClient, path);
      if (!live()) return;
      if (!target) {
        setVaultError(zh ? "上次笔记库的会话已结束，请重新选择文件夹。" : "The previous vault session ended. Choose the folder again.");
        return;
      }
      await mountVault(target, resume ?? vaultHistory.find(item => item.folder === path), live);
    } catch {
      if (live()) setVaultError(zh ? "无法打开这个笔记库，请检查目录权限后重试。" : "Could not open the vault. Check folder permissions and retry.");
    } finally {
      actionBusy.current = false;
      setVaultBusy(false);
    }
  };

  const restoreVault = useEffectEvent((live: () => boolean) => {
    if (autoRestored.current || vaultScope.current || dirtyRef.current || actionBusy.current) return;
    autoRestored.current = true;
    const last = vaultHistory[0];
    if (last) void openVault(last, live);
  });
  useEffect(() => {
    if (!canChooseFolder) return;
    let live = true;
    queueMicrotask(() => { if (live) restoreVault(() => live); });
    return () => { live = false; };
  }, [canChooseFolder]);

  const showVaultChooser = () => {
    if (vaultHistory.length) setVaultChooser(true);
    else void openVault();
  };

  const rememberNavigation = (folder: string, note: string | undefined) => {
    const value = { folder, ...(note && { note }) };
    setVaultHistory(writeRecentVault(value));
  };

  const refreshFolder = async (target: FolderVault, path: string) => {
    const entries = await listVaultFolder(sessionClient, target, path);
    if (vaultScope.current === target) setFolders(prev => ({ ...prev, [path]: entries }));
  };

  const toggleFolder = (path: string) => {
    if (!vault) return;
    selection.current++;
    setWorkingFolder(path);
    if (expandedFolders.includes(path)) setExpandedFolders(prev => prev.filter(item => item !== path));
    else {
      setExpandedFolders(prev => [...prev, path]);
      if (!Object.hasOwn(folders, path)) void refreshFolder(vault, path).catch(() => {
        if (vaultScope.current === vault) {
          setVaultError(zh ? "无法读取该目录。" : "Could not read this folder.");
          setExpandedFolders(prev => prev.filter(item => item !== path));
        }
      });
    }
  };

  const showTab = (path: string) => {
    setTabs(prev => prev.includes(path) ? prev
      : path && !activeNoteId && prev.includes("") ? prev.map(tab => tab === "" ? path : tab)
      : [...prev, path]);
    setActiveNoteId(path);
    if (vault && path) rememberNavigation(vault.path, path);
    setReading(tabReadingMode.current.get(path) ?? false);
  };

  const openFile = async (path: string) => {
    if (!vault) return;
    const request = ++selection.current;
    setVaultError("");
    setVaultNotice("");
    setWorkingFolder(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
    if (notes.some(note => note.id === path)) { showTab(path); return; }
    try {
      const content = await sessionClient.readWorkspaceFile(vault.actorId, path);
      if (request !== selection.current) return;
      setNotes(prev => prev.some(note => note.id === path) ? prev : [...prev, {
        id: path, path, content: editorText(content), title: path.split("/").at(-1)!.replace(/\.md$/i, ""), rev: 0, updatedAt: new Date().toISOString(),
      }]);
      setBaseline(prev => ({ ...prev, [path]: content }));
      showTab(path);
    } catch {
      if (request === selection.current) setVaultError(zh ? "无法读取此 Markdown 文件。" : "Could not read this Markdown file.");
    }
  };

  const resolveLink = (href: string): (() => void) | null => {
    const link = resolveNotebookLink(href, activeNote?.path ?? "");
    if (!link) return null;
    if (link.type === "external") return () => {
      void host.bridge.openExternal?.(link.url).catch(() => setVaultError(zh ? "无法打开链接。" : "Could not open the link."));
    };
    if (!vault && link.path !== activeNote?.path) return null;
    return () => {
      if (link.path === activeNote?.path) {
        if (link.heading) {
          const index = outline.findIndex(item => headingKey(item.text) === link.heading);
          if (index !== -1) jumpToHeading(outline[index], index);
        }
        return;
      }
      setLinkedHeading(link.heading ? { path: link.path, heading: link.heading } : undefined);
      void openFile(link.path);
    };
  };
  onNotebookLink.current = href => resolveLink(href)?.();
  resolveLinkRef.current = resolveLink;

  useEffect(() => {
    if (!linkedHeading || activeNote?.path !== linkedHeading.path || deferredSource !== activeNote.content) return;
    const target = outline.findIndex(item => headingKey(item.text) === linkedHeading.heading);
    setLinkedHeading(undefined);
    if (target !== -1) requestAnimationFrame(() => jumpToHeading(outline[target], target));
  }, [linkedHeading, activeNote?.path, deferredSource, outline]);

  const saveNote = useCallback(async (target: FolderVault, note: NotebookNote, draft: string, prior: string, automatic: boolean) => {
    if (vaultScope.current !== target || actionBusy.current || editorText(prior) === draft) return;
    actionBusy.current = true;
    setVaultBusy(true);
    setSavingPath(note.id);
    if (!automatic) setVaultError("");
    try {
      const content = vaultText(draft, prior);
      await saveVaultNote(sessionClient, target, note.path, content, prior);
      setBaseline(prev => ({ ...prev, [note.id]: content }));
      setFailedSaves(previous => {
        if (!previous.has(note.id)) return previous;
        const next = new Set(previous);
        next.delete(note.id);
        return next;
      });
    } catch {
      // Never retry a failed automatic write until the author explicitly chooses Save.
      setFailedSaves(previous => new Set([...previous, note.id]));
    } finally {
      actionBusy.current = false;
      setSavingPath(undefined);
      setVaultBusy(false);
    }
  }, [sessionClient]);

  const saveActive = async () => {
    if (!vault || !activeNote || viewRef.current?.composing || viewRef.current?.compositionStarted) return;
    const prior = baseline[activeNote.id];
    if (prior === undefined) return;
    const draft = viewRef.current?.state.doc.toString() ?? activeNote.content;
    await saveNote(vault, activeNote, draft, prior, false);
  };

  useEffect(() => {
    if (!vault || vaultBusy) return;
    const note = notes.find(item => dirtyPaths.has(item.id) && !failedSaves.has(item.id));
    if (!note) return;
    let timer: ReturnType<typeof setTimeout>;
    const saveWhenIdle = () => {
      const active = note.id === activeNoteId;
      const view = viewRef.current;
      if (active && (view?.composing || view?.compositionStarted)) {
        timer = setTimeout(saveWhenIdle, 500);
        return;
      }
      const draft = active ? view?.state.doc.toString() ?? note.content : note.content;
      void saveNote(vault, note, draft, baseline[note.id], true);
    };
    timer = setTimeout(saveWhenIdle, 1800);
    return () => clearTimeout(timer);
  }, [vault, vaultBusy, baseline, notes, dirtyPaths, activeNoteId, failedSaves, saveNote]);

  const copyDraft = async () => {
    const draft = viewRef.current?.state.doc.toString() ?? activeNote?.content;
    if (draft === undefined) return;
    try {
      await navigator.clipboard.writeText(draft);
      setVaultNotice(zh ? "草稿已复制。原文件未被覆盖。" : "Draft copied. The file was not overwritten.");
    } catch {
      setVaultError(zh ? "未能复制草稿。文章仍在编辑器中。" : "Could not copy the draft. It is still open in the editor.");
    }
  };

  useEffect(() => {
    if (!vaultNotice) return;
    const timer = setTimeout(() => setVaultNotice(""), 4000);
    return () => clearTimeout(timer);
  }, [vaultNotice]);

  const reloadActiveFromDisk = async () => {
    if (!vault || !activeNote || actionBusy.current) return;
    actionBusy.current = true;
    setVaultBusy(true);
    setVaultError("");
    setVaultNotice("");
    try {
      const disk = await sessionClient.readWorkspaceFile(vault.actorId, activeNote.path);
      if (vaultScope.current !== vault) return;
      const nextContent = editorText(disk);
      discardedEditorNote.current = activeNote.id;
      editorTabs.current.delete(activeNote.id);
      setBaseline(prev => ({ ...prev, [activeNote.id]: disk }));
      setNotes(prev => prev.map(note => note.id === activeNote.id
        ? { ...note, content: nextContent, rev: 0, updatedAt: new Date().toISOString() }
        : note));
      setFailedSaves(prev => {
        if (!prev.has(activeNote.id)) return prev;
        const next = new Set(prev);
        next.delete(activeNote.id);
        return next;
      });
      const view = viewRef.current;
      if (view) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: nextContent },
          selection: { anchor: 0 },
          annotations: isolateHistory.of("full"),
        });
      }
      setVaultNotice(zh ? "已从磁盘重新加载。" : "Reloaded from disk.");
    } catch {
      setVaultError(zh ? "无法读取磁盘文件，请检查文件是否仍存在。" : "Could not read the file from disk.");
    } finally {
      actionBusy.current = false;
      setVaultBusy(false);
    }
  };

  const refreshVault = async () => {
    if (!vault || actionBusy.current) return;
    setVaultBusy(true);
    setVaultError("");
    try {
      const targets = ["", ...expandedFolders];
      const updates = await Promise.all(targets.map(async dir => [dir, await listVaultFolder(sessionClient, vault, dir)] as const));
      if (vaultScope.current !== vault) return;
      setFolders(prev => ({ ...prev, ...Object.fromEntries(updates) }));
    } catch {
      if (vaultScope.current === vault) setVaultError(zh ? "无法刷新笔记库目录。" : "Could not refresh the vault folder.");
    } finally {
      setVaultBusy(false);
    }
  };

  const openQuickSwitcher = async () => {
    if (!vault) return;
    setQuickOpen(true);
    setQuickQuery("");
    setQuickIndex(0);
    setQuickLoading(true);
    try {
      const files = await collectVaultNotes(sessionClient, vault);
      if (vaultScope.current === vault) setQuickFiles(files);
    } catch {
      if (vaultScope.current === vault) {
        const seen = new Set<string>();
        const fallback = Object.values(folders).flat().filter(entry => {
          if (entry.kind !== "file" || seen.has(entry.path)) return false;
          seen.add(entry.path);
          return true;
        }).sort((a, b) => a.path.localeCompare(b.path));
        setQuickFiles(fallback);
      }
    } finally {
      setQuickLoading(false);
    }
  };

  const saveRecoveryCopy = async () => {
    if (!vault || !activeNote || actionBusy.current || viewRef.current?.compositionStarted) return;
    const draft = viewRef.current?.state.doc.toString() ?? activeNote.content;
    const parent = activeNote.path.includes("/") ? activeNote.path.slice(0, activeNote.path.lastIndexOf("/")) : "";
    const name = `Recovered-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-${crypto.randomUUID().slice(0, 8)}.md`;
    const path = parent ? `${parent}/${name}` : name;
    actionBusy.current = true;
    setVaultBusy(true);
    setVaultError("");
    setVaultNotice("");
    try {
      // The original file and open draft are left untouched. This can only create a new file.
      await saveVaultNote(sessionClient, vault, path, vaultText(draft, baseline[activeNote.id] ?? ""), null);
      setVaultNotice(zh ? `已保存副本：${path}。原文件未覆盖。` : `Saved a copy: ${path}. The original file was not overwritten.`);
      await refreshFolder(vault, parent).catch(() => {});
      if (parent) setExpandedFolders(prev => prev.includes(parent) ? prev : [...prev, parent]);
    } catch {
      setVaultError(zh ? "无法保存副本。草稿仍在，可先复制出来。" : "Could not save a copy. The draft is still open; you can copy it.");
    } finally {
      actionBusy.current = false;
      setVaultBusy(false);
    }
  };

  const createFile = async () => {
    if (!vault || actionBusy.current) return;
    const parent = workingFolder;
    const request = ++selection.current;
    const prefix = parent ? `${parent}/` : "";
    actionBusy.current = true;
    setVaultBusy(true);
    setVaultError("");
    setVaultNotice("");
    try {
      const entries = await listVaultFolder(sessionClient, vault, parent);
      const unsavedNames = notes.flatMap(note => {
        const name = note.path.startsWith(prefix) ? note.path.slice(prefix.length) : "";
        return name && !name.includes("/") ? [name] : [];
      });
      const name = untitledNoteFilename(zh ? "未命名" : "Untitled", [...entries.map(entry => entry.name), ...unsavedNames]);
      const path = `${prefix}${name}`;
      // null requires a new file. An external creator racing this write never gets overwritten.
      await saveVaultNote(sessionClient, vault, path, "", null);
      if (vaultScope.current !== vault) return;
      setFolders(prev => ({ ...prev, [parent]: [...entries, { name, kind: "file", path }] }));
      if (parent) setExpandedFolders(prev => prev.includes(parent) ? prev : [...prev, parent]);
      if (selection.current === request) {
        setNotes(prev => prev.some(note => note.id === path) ? prev : [...prev, {
          id: path, path, content: "", title: name.slice(0, -3), rev: 0, updatedAt: new Date().toISOString(),
        }]);
        setBaseline(prev => ({ ...prev, [path]: "" }));
        setFocusOnOpen(path);
        showTab(path);
      }
      await refreshFolder(vault, parent).catch(() => {});
    } catch {
      if (vaultScope.current === vault) setVaultError(zh ? "无法新建笔记，请确认目录仍存在且可写，刷新后重试。"
        : "Could not create a note. Check that the folder exists and is writable, then refresh and retry.");
    } finally {
      actionBusy.current = false;
      setVaultBusy(false);
    }
  };

  useEffect(() => {
    if (focusOnOpen && activeNoteId === focusOnOpen) {
      viewRef.current?.focus();
      setFocusOnOpen(undefined);
    }
  }, [focusOnOpen, activeNoteId]);

  const closeTab = (id: string, discard = false) => {
    const note = notes.find(entry => entry.id === id);
    if (!discard && note && dirtyPaths.has(id)) {
      setCloseConfirmation(id);
      return;
    }
    setCloseConfirmation(undefined);
    selection.current++;
    const remaining = tabs.filter(tab => tab !== id);
    setTabs(remaining.length ? remaining : [""]);
    if (activeNoteId === id) {
      const next = remaining[Math.max(0, tabs.indexOf(id) - 1)] ?? "";
      setActiveNoteId(next);
      setReading(tabReadingMode.current.get(next) ?? false);
      if (vault && next) rememberNavigation(vault.path, next);
    }
    if (id) {
      if (activeNoteId === id) discardedEditorNote.current = id;
      editorTabs.current.delete(id);
      tabScroll.current.delete(id);
      tabReadingMode.current.delete(id);
      setFailedSaves(previous => {
        if (!previous.has(id)) return previous;
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
      setNotes(prev => prev.filter(entry => entry.id !== id));
      setBaseline(prev => Object.fromEntries(Object.entries(prev).filter(([path]) => path !== id)));
    }
  };

  const focusFileTree = () => {
    if (!host.sidebar && !vaultOpen) {
      setVaultOpen(true);
      requestAnimationFrame(() => treeRef.current?.querySelector("button")?.focus());
      return;
    }
    const tree = treeRef.current;
    (tree?.querySelector<HTMLButtonElement>('button[aria-current="true"]') ??
      tree?.querySelector<HTMLButtonElement>("button") ?? tree)?.focus();
  };

  const openBlank = () => {
    selection.current++;
    showTab("");
  };

  const treeItems = (path: string): TreeItem[] => (folders[path] ?? []).map(entry => ({
    id: entry.path,
    label: <span className={styles.treeItem}>
      {entry.kind === "dir" ? <ChevronRight size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
      <span title={entry.name}>{entry.kind === "file" ? entry.name.replace(/\.md$/i, "") : entry.name}</span>
    </span>,
    ...(entry.kind === "dir" ? { children: expandedFolders.includes(entry.path) ? treeItems(entry.path) : [] } : {}),
  }));

  const copyNotePath = async (path: string) => {
    if (!vault) return;
    const sep = /^[A-Za-z]:[\\/]|^\\\\/.test(vault.path) ? "\\" : "/";
    const absolute = vault.path.replace(/[\\/]+$/, "") + sep + path.replaceAll("/", sep);
    try {
      await navigator.clipboard.writeText(absolute);
      setVaultNotice(zh ? "已复制文件路径。" : "File path copied.");
    } catch {
      setVaultError(zh ? "无法复制文件路径。" : "Could not copy file path.");
    }
  };

  const applyFileOperation = async () => {
    if (!vault || !fileOperation || actionBusy.current) return;
    const { path, action, title } = fileOperation;
    if (dirtyPaths.has(path)) {
      setFileOperationError(zh ? "请先保存这份笔记的改动。" : "Save this note’s changes first.");
      return;
    }
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const filename = action === "rename" ? renameNoteFilename(title) : undefined;
    if (action === "rename" && !filename) {
      setFileOperationError(zh ? "请输入有效的文件名。" : "Enter a valid file name.");
      return;
    }
    const next = filename ? (parent ? `${parent}/${filename}` : filename) : undefined;
    if (next === path) { setFileOperation(undefined); return; }
    actionBusy.current = true;
    setVaultBusy(true);
    setFileOperationError("");
    setVaultNotice("");
    try {
      if (next) {
        const entries = await listVaultFolder(sessionClient, vault, parent);
        const key = filename!.normalize("NFC").toLowerCase();
        if (entries.some(item => item.path !== path && item.name.normalize("NFC").toLowerCase() === key)
            || notes.some(note => note.path === next)) {
          setFileOperationError(zh ? "这个目录已有同名文件。" : "A file with that name already exists.");
          return;
        }
      }
      const target = vault.manageFiles ? vault : await upgradeFolderVault(host, sessionClient, vault);
      if (vaultScope.current !== vault) return;
      await changeVaultFile(sessionClient, target, path, action, next);
      if (vaultScope.current !== vault) return;
      if (target !== vault) { vaultScope.current = target; setVault(target); }
      if (path === activeNoteId) cancelAudits();
      if (next) {
        // Update the open tab and its on-disk baseline without reopening or losing other drafts.
        const moveKey = <T,>(map: Map<string, T>) => {
          const item = map.get(path);
          if (item !== undefined) map.set(next, item);
          map.delete(path);
        };
        if (path === activeNoteId && viewRef.current) {
          discardedEditorNote.current = path;
          editorTabs.current.set(next, {
            source: viewRef.current.state.doc.toString(),
            state: viewRef.current.state.toJSON({ history: historyField, corrections: correctionHistoryField }),
          });
        } else {
          moveKey(editorTabs.current);
        }
        moveKey(tabScroll.current);
        moveKey(tabReadingMode.current);
        setNotes(prev => prev.map(note => note.id === path ? { ...note, id: next, path: next, title: filename!.slice(0, -3) } : note));
        setTabs(prev => prev.map(tab => tab === path ? next : tab));
        setBaseline(prev => {
          if (!Object.hasOwn(prev, path)) return prev;
          const updated = { ...prev, [next]: prev[path] };
          delete updated[path];
          return updated;
        });
        if (activeNoteId === path) setActiveNoteId(next);
        if (activeNoteId === path || vaultHistory.find(entry => entry.folder === vault.path)?.note === path) {
          rememberNavigation(vault.path, next);
        }
      } else {
        if (tabs.includes(path) || notes.some(note => note.id === path)) closeTab(path, true);
        if (vaultHistory.find(entry => entry.folder === vault.path)?.note === path) {
          const remaining = tabs.filter(tab => tab !== path);
          const selectionAfterClose = activeNoteId === path ? remaining[Math.max(0, tabs.indexOf(path) - 1)] : activeNote?.path;
          rememberNavigation(vault.path, selectionAfterClose || undefined);
        }
      }
      setFileOperation(undefined);
      setVaultNotice(next ? (zh ? "已重命名。" : "Note renamed.") : (zh ? "已移到笔记库的 .trash 目录。" : "Moved to the vault’s .trash folder."));
      await refreshFolder(target, parent).catch(() => {});
    } catch {
      setFileOperationError(zh ? "操作未确认。请检查文件和目录权限，刷新后再试。" : "File change was not confirmed. Check the vault and refresh before retrying.");
    } finally {
      actionBusy.current = false;
      setVaultBusy(false);
    }
  };

  const handleCreateNote = () => {
    if (!legacy) { void createFile(); return; }
    const id = `note-${Date.now()}.md`;
    const next: NotebookNote = {
      id,
      title: "未命名笔记",
      path: id,
      content: "# 未命名笔记\n\n",
      rev: 0,
      updatedAt: new Date().toISOString(),
    };
    setNotes((prev) => [next, ...prev]);
    setActiveNoteId(id);
  };

  const handleTitleChange = (title: string) => {
    if (!activeNote) return;
    setNotes((prev) =>
      prev.map((n) => (n.id === activeNote.id ? { ...n, title } : n)),
    );
  };

  const removeSuggestion = (item: MarginSuggestion) => {
    setMarginSuggestions(prev => prev.filter(value => value.suggestion_id !== item.suggestion_id));
  };

  const dismissMarginSuggestion = (item: MarginSuggestion) => {
    if (dismissed.current.size >= 128) dismissed.current.delete(dismissed.current.values().next().value!);
    dismissed.current.add(suggestionKey(item));
    const target = feedbackTarget(item);
    if (target) {
      profile.current = dismissWritingSuggestion(profile.current, target, Date.now());
      saveWritingProfile(profile.current);
    }
    removeSuggestion(item);
  };

  const acceptMarginSuggestion = (item: MarginSuggestion) => {
    const view = viewRef.current;
    if (view?.composing || view?.compositionStarted || view?.state.readOnly || !modelEnabled) return;
    if (!view || item.doc_id !== noteId || revision.current !== item.base_rev || item.line_number > view.state.doc.lines) {
      removeSuggestion(item);
      return;
    }
    const line = view.state.doc.line(item.line_number);
    const lastLine = item.line_end ?? item.line_number;
    if (lastLine < line.number || lastLine > view.state.doc.lines) { removeSuggestion(item); return; }
    const anchor = view.state.doc.sliceString(line.from, view.state.doc.line(lastLine).to);
    if (item.anchor !== anchor) { removeSuggestion(item); return; }
    const snapshot = view.state.doc.toString();
    let appliedEdit = false;
    if (item.draft || item.patch) {
      const protectedRanges = findMarkdownProtectedRanges(snapshot);
      if (item.draft && /^\s*(?:\/\/ai|\?\?)\s+\S/.test(line.text) &&
          !protectedRanges.some(range => range.from < line.to && range.to > line.from)) {
        const draft = item.draft.replace(/[\\`*_{}<>\[\]()#!|~$]/g, "\\$&").trim();
        if (draft) {
          view.dispatch({ changes: { from: line.from, to: line.to, insert: draft }, annotations: isolateHistory.of("full") });
          appliedEdit = true;
        }
      } else if (item.patch?.tier === "L2_MARGIN" && !userLockedBlocksRef.current.has(item.block_id) && item.patch.doc_id === noteId &&
          item.patch.base_rev === item.base_rev && item.patch.block_id === `line-${line.number}` &&
          !item.patch.edits.some(edit => protectedRanges.some(range => range.from < line.from + edit.to_offset && range.to > line.from + edit.from_offset) ||
              memoryRef.current.protected_terms.some(term => term && anchor.indexOf(term, Math.max(0, edit.from_offset - term.length + 1)) >= 0 &&
                anchor.indexOf(term, Math.max(0, edit.from_offset - term.length + 1)) < edit.to_offset))) {
        const applied = applyBlockEdits(anchor, item.patch.edits);
        if (applied.ok) {
          view.dispatch({
            changes: item.patch.edits.map(edit => ({ from: line.from + edit.from_offset, to: line.from + edit.to_offset, insert: edit.replacement })),
            annotations: [gardenerOrigin.of("duya-gardener"), isolateHistory.of("full"), Transaction.userEvent.of("input.rewrite")],
          });
          appliedEdit = true;
          if (line.from === rebaseWritingBlock(view.state, line.from, applied.text, revision.current, revision.current, [], true)?.from) {
            fastCheckpoints.current.set(line.from, applied.text);
          }
          if (item.category === "ime") {
            for (const edit of item.patch.edits) {
              const key = JSON.stringify([item.doc_id, item.block_id, line.text.slice(0, 120)]);
              personalIme.current = recordImeAcceptance(personalIme.current, edit.expected_text, edit.replacement, key);
            }
            savePersonalIme(personalIme.current);
          }
        }
      }
    }
    const feedback = feedbackTarget(item);
    if (feedback && feedback.kind !== "inline_draft" && (!(item.patch || item.draft) || appliedEdit)) {
      profile.current = promoteWritingPreference(acceptWritingSuggestion(profile.current, feedback), feedback.kind);
      saveWritingProfile(profile.current);
    }
    removeSuggestion(item);
  };

  const protectTerm = (term: string, item: MarginSuggestion) => {
    const cleaned = term.trim();
    if (!cleaned) return;
    setMemory(prev => ({
      ...prev,
      protected_terms: [...new Set([...prev.protected_terms, cleaned])].slice(-120),
    }));
    dismissMarginSuggestion(item);
    setVaultNotice(zh ? `已保护「${cleaned}」` : `Protected “${cleaned}”`);
  };

  selectionAiRef.current = (mode, from, to) => {
    const view = viewRef.current;
    if (!view || !noteId || modelStateRef.current !== "ready" || !handleRef.current) return;
    const block = writingBlockAt(view.state.doc, from, view.state);
    const firstLine = block?.firstLine ?? view.state.doc.lineAt(from).number;
    const lastLine = block?.lastLine ?? view.state.doc.lineAt(to).number;
    const blockFrom = block?.from ?? view.state.doc.line(firstLine).from;
    const blockTo = block?.to ?? view.state.doc.line(lastLine).to;
    if (from < blockFrom || to > blockTo || from >= to) {
      const instructions: Record<typeof mode, string> = {
        polish: zh ? "润色并提升选中内容的表达质量，保持原意与格式结构。" : "Polish the selected text while preserving meaning and structure.",
        proofread: zh ? "校对选中内容中的错别字、语法与格式问题，仅做必要修正。" : "Proofread the selected text for typos, grammar, and formatting.",
        tighten: zh ? "精简选中内容，去除冗余表达，保留所有关键事实与术语。" : "Tighten the selected text by removing redundancy while keeping facts and terms.",
        clarify: zh ? "让选中内容的表述更清晰易懂，不增加未经证实的信息。" : "Clarify the selected text without inventing facts.",
      };
      selectionEditSubmitRef.current(from, to, view.state.sliceDoc(from, to), instructions[mode]);
      return;
    }
    requestAudit("fast", noteId, firstLine, lastLine, {
      mode,
      selection: { from: from - blockFrom, to: to - blockFrom },
    });
  };

  selectionEditCancelRef.current = requestId => {
    const pending = pendingSelectionEditRef.current;
    if (pending?.event.request_id === requestId) {
      clearTimeout(pending.timeout);
      pendingSelectionEditRef.current = null;
    }
    void handleRef.current?.send({ type: "editor.cancel_selection_edit", request_id: requestId }).catch(() => {});
  };

  selectionEditSubmitRef.current = (from, to, selectedText, instruction) => {
    const view = viewRef.current;
    const handle = handleRef.current;
    if (!view || !handle || !noteId || !crypto.randomUUID || view.composing || view.compositionStarted) return;
    if (selectedText.length > 16_000) {
      const dummyId = crypto.randomUUID();
      startAiEditLoading(view, from, to, selectedText, instruction, dummyId);
      setAiEditNotice(view, dummyId, zh ? "选中内容过长，请缩小范围后再试。" : "Selection is too long. Select a smaller section.", true);
      return;
    }
    if (pendingSelectionEditRef.current) {
      clearTimeout(pendingSelectionEditRef.current.timeout);
      void handle.send({ type: "editor.cancel_selection_edit", request_id: pendingSelectionEditRef.current.event.request_id }).catch(() => {});
      pendingSelectionEditRef.current = null;
    }
    const requestId = crypto.randomUUID();
    const docText = view.state.doc.toString();
    const contextBefore = docText.slice(Math.max(0, from - 1500), from);
    const contextAfter = docText.slice(to, Math.min(docText.length, to + 1500));
    const event: SelectionEditEvent = {
      type: "editor.selection_edit",
      request_id: requestId,
      ...(activeModelRoutes.current && { model_profile: activeModelRoutes.current.slow }),
      doc_id: noteId,
      rev: revision.current,
      title: noteTitle.current.slice(0, 240),
      selected_text: selectedText,
      instruction,
      ...(contextBefore && { context_before: contextBefore }),
      ...(contextAfter && { context_after: contextAfter }),
      protected_terms: memoryRef.current.protected_terms.filter(term => term.length <= 160 && selectedText.includes(term)).slice(-120),
    };
    const fail = () => {
      if (pendingSelectionEditRef.current?.event !== event) return;
      clearTimeout(pendingSelectionEditRef.current.timeout);
      pendingSelectionEditRef.current = null;
      void handle.send({ type: "editor.cancel_selection_edit", request_id: requestId }).catch(() => {});
      const currentView = viewRef.current;
      if (currentView) {
        setAiEditNotice(
          currentView,
          requestId,
          zh ? "AI 编辑请求失败或超时，请重试。" : "AI edit failed or timed out. Please try again.",
          true,
        );
      }
    };
    startAiEditLoading(view, from, to, selectedText, instruction, requestId);
    pendingSelectionEditRef.current = { event, timeout: setTimeout(fail, SLOW_AUDIT_TIMEOUT_MS) };
    void handle.send(event as unknown as JsonValue).catch(fail);
  };

  const polishCurrentParagraph = () => {
    const view = viewRef.current;
    if (!view || !noteId || modelStateRef.current !== "ready" || !handleRef.current) return;
    const head = view.state.selection.main.head;
    const block = writingBlockAt(view.state.doc, head, view.state);
    const firstLine = block?.firstLine ?? view.state.doc.lineAt(head).number;
    const lastLine = block?.lastLine ?? firstLine;
    requestAudit("fast", noteId, firstLine, lastLine, { mode: "polish" });
  };

  const rewriteActions = useRef({ accept: acceptMarginSuggestion, dismiss: dismissMarginSuggestion, protect: protectTerm });
  rewriteActions.current = { accept: acceptMarginSuggestion, dismiss: dismissMarginSuggestion, protect: protectTerm };
  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.selection.main.empty) return;
    queueMicrotask(() => {
      if (viewRef.current === view) view.dispatch({ effects: refreshAuthoringControls.of(true) });
    });
  }, [modelState]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    showInlineRewrites(view, !reading && modelEnabled ? marginSuggestions.filter(item =>
      item.doc_id === noteId && item.base_rev === revision.current).filter(isInlineCard) : [], zh,
    item => { rewriteActions.current.accept(item); view.focus(); },
    item => { rewriteActions.current.dismiss(item); view.focus(); },
    (term, item) => { rewriteActions.current.protect(term, item); view.focus(); });
  }, [marginSuggestions, modelEnabled, reading, noteId, zh]);

  const sortedSuggestions = useMemo(() => [...marginSuggestions].sort((a, b) => a.line_number - b.line_number), [marginSuggestions]);
  const dismissAllSuggestions = () => {
    for (const item of marginSuggestions) dismissMarginSuggestion(item);
  };

  const searchMatches = useMemo(() => {
    if (!searchOpen || !searchQuery || !activeNote || !viewRef.current) return [];
    return findMatches(viewRef.current.state.doc, searchQuery, caseSensitive);
  }, [searchOpen, searchQuery, caseSensitive, activeNote?.content, activeNote?.id]);

  const activeSearchIndex = searchMatches.length
    ? ((searchIndex % searchMatches.length) + searchMatches.length) % searchMatches.length
    : 0;

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.selection.main.empty) return;
    queueMicrotask(() => {
      if (viewRef.current === view) view.dispatch({ effects: refreshAuthoringControls.of(true) });
    });
  }, [modelState]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setNoteSearch.of(searchOpen && searchQuery ? { query: searchQuery, caseSensitive, activeIndex: activeSearchIndex } : null),
    });
  }, [searchOpen, searchQuery, caseSensitive, activeSearchIndex, searchMatches, activeNote?.id]);

  const openFind = (withReplace: boolean) => {
    if (!activeNote) return;
    if (reading) {
      tabReadingMode.current.set(activeNote.id, false);
      setReading(false);
    }
    const view = viewRef.current;
    if (view) {
      const sel = view.state.selection.main;
      if (!sel.empty && sel.to - sel.from <= 120) {
        const selected = view.state.sliceDoc(sel.from, sel.to);
        if (!selected.includes("\n")) setSearchQuery(selected);
      }
    }
    setSearchOpen(true);
    setReplaceOpen(withReplace);
    setSearchIndex(0);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  };

  const closeFind = () => {
    setSearchOpen(false);
    viewRef.current?.focus();
  };

  const stepSearchMatch = (delta: number) => {
    if (!searchMatches.length) return;
    const next = ((activeSearchIndex + delta) % searchMatches.length + searchMatches.length) % searchMatches.length;
    setSearchIndex(next);
    const match = searchMatches[next];
    if (match && viewRef.current) {
      viewRef.current.dispatch({
        selection: { anchor: match.from, head: match.to },
        effects: EditorView.scrollIntoView(match.from, { y: "center" }),
      });
    }
  };

  const toggleReadingMode = () => {
    if (!activeNote) return;
    const previousOffset = paperScroll.current?.scrollTop;
    const nextReading = !reading;
    tabReadingMode.current.set(activeNote.id, nextReading);
    setReading(nextReading);
    if (nextReading) setSearchOpen(false);
    requestAnimationFrame(() => {
      if (paperScroll.current && previousOffset !== undefined) paperScroll.current.scrollTop = previousOffset;
      if (!nextReading) viewRef.current?.focus();
    });
  };

  const closeOtherTabs = (keepId: string) => {
    const others = tabs.filter(id => id !== keepId);
    const clean = others.filter(id => !id || !dirtyPaths.has(id));
    for (const id of clean) {
      if (!id) continue;
      editorTabs.current.delete(id);
      tabScroll.current.delete(id);
      tabReadingMode.current.delete(id);
    }
    const kept = tabs.filter(id => id === keepId || !clean.includes(id));
    setTabs(kept.length ? kept : [keepId]);
    setNotes(prev => prev.filter(entry => !clean.includes(entry.id)));
    setBaseline(prev => Object.fromEntries(Object.entries(prev).filter(([path]) => !clean.includes(path))));
    showTab(keepId);
    if (clean.length < others.length) {
      setVaultNotice(zh ? "已保留未保存的标签页。" : "Kept tabs with unsaved changes.");
    }
  };

  const quickMatches = useMemo(() => {
    const q = quickQuery.trim().toLowerCase();
    if (!q) return quickFiles;
    return quickFiles.filter(entry => entry.path.toLowerCase().includes(q));
  }, [quickFiles, quickQuery]);

  const wordStats = useMemo(() => activeNote ? countNotebookWords(deferredSource) : undefined, [activeNote?.id, deferredSource]);
  const jumpToMarginNote = (item: MarginSuggestion) => {
    const view = viewRef.current;
    if (!view || item.doc_id !== noteId || item.base_rev !== revision.current || item.line_number > view.state.doc.lines) return;
    if (reading) {
      if (noteId) tabReadingMode.current.set(noteId, false);
      setReading(false);
    }
    requestAnimationFrame(() => {
      if (view !== viewRef.current || item.base_rev !== revision.current) return;
      view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(item.line_number).from, { y: "center" }) });
    });
  };

  const currentCanReview = canReviewWholeNote(activeNote?.content ?? "");
  const reviewHint = modelState === "unavailable"
    ? (zh ? "模型暂不可用，正文不会被自动修改。" : "The model is unavailable. The document will not be changed.")
    : !currentCanReview
      ? (zh ? "全文检查只支持 16,000 字符、400 行以内的笔记。" : "Full-note review supports up to 16,000 characters and 400 lines.")
      : trackStatus === "slow_track" ? (zh ? "正在检查…" : "Reviewing…")
      : lastReviewedRevision === revision.current ? (zh ? "检查完成，目前没有待处理建议。" : "Review complete. No pending suggestions.")
      : (zh ? "目前没有待处理建议。" : "No pending suggestions.");

  const statusLabel =
    modelEnabled && modelState === "connecting" ? (zh ? "连接中" : "Connecting")
      : modelEnabled && modelState === "unavailable" ? (zh ? "模型暂不可用" : "Model unavailable")
      : trackStatus === "fast_track"
      ? zh
        ? "整理段落"
        : "Polishing"
      : trackStatus === "slow_track"
        ? draftingDirective
          ? (zh ? "起草中" : "Drafting")
          : (zh ? "巡检全文" : "Reviewing")
        : zh
          ? "就绪"
          : "Ambient";

  const vaultSidebar = (host.sidebar || vaultOpen) && (
    <aside className={styles.vaultRail} aria-label={zh ? "笔记库" : "Vault notes"}>
      <div className={styles.vaultHeader}>
        <span title={vault?.path}>{vault?.path.split(/[\\/]/).filter(Boolean).at(-1) ?? (zh ? "笔记库" : "Vault")}</span>
        {vault && <button type="button" className={styles.iconBtn} disabled={vaultBusy} onClick={() => void openQuickSwitcher()}
          title={`${zh ? "快速打开笔记" : "Quick open note"} (${modKey}P)`} aria-label={zh ? "快速打开笔记" : "Quick open note"}><Search size={14} /></button>}
        {vault && <button type="button" className={styles.iconBtn} disabled={vaultBusy} onClick={() => void refreshVault()}
          title={zh ? "刷新目录" : "Refresh folder"} aria-label={zh ? "刷新目录" : "Refresh folder"}><RefreshCw size={14} /></button>}
        {canChooseFolder && <button type="button" className={styles.iconBtn} disabled={vaultBusy} onClick={showVaultChooser}
          aria-label={zh ? "打开文件夹" : "Open folder"}><FolderOpen size={15} /></button>}
        <button type="button" className={styles.iconBtn} onClick={handleCreateNote} disabled={!legacy && (!vault || vaultBusy)} title={`${zh ? "新建笔记" : "New note"} (${modKey}N)`} aria-label={zh ? "新建笔记" : "New note"}>
          <Plus size={14} />
        </button>
      </div>
      <div className={styles.vaultList} ref={treeRef} tabIndex={-1}>
        {vault && (folders[""]?.length ? <TreeView items={treeItems("")} label={zh ? "文件树" : "File tree"} selected={activeNoteId}
          expanded={expandedFolders} onToggle={toggleFolder} onSelect={path => void openFile(path)}
          onItemMenu={(path, x, y, trigger) => setFileMenu({ path, x, y, trigger })} />
          : !vaultBusy && <p className={styles.vaultEmpty}>{zh ? "目录中还没有 Markdown 笔记，点击上方 + 新建。" : "No Markdown notes here yet. Use + above to create one."}</p>)}
        {legacy && notes.map((note) => (
          <button key={note.id} type="button" className={`${styles.vaultItem} ${note.id === activeNote?.id ? styles.vaultItemActive : ""}`} onClick={() => setActiveNoteId(note.id)}>
            <span className={styles.vaultItemTitle}>{note.title || note.id}</span>
          </button>
        ))}
      </div>
      {vault && <div className={styles.vaultFooter}>
        <span>{workingFolder || (zh ? "根目录" : "Root folder")}</span>
        {workingFolder && <button type="button" className={styles.vaultFolderBtn}
          aria-label={zh ? "切回根目录" : "Switch to root folder"}
          title={zh ? "切回根目录" : "Switch to root folder"}
          onClick={() => setWorkingFolder("")}><X size={12} /></button>}
      </div>}
    </aside>
  );

  const fileDirty = (id: string) => dirtyPaths.has(id);
  const activeSaveFailed = Boolean(activeNote && failedSaves.has(activeNote.id) && fileDirty(activeNote.id));
  const activeSaveState = activeNote && (savingPath === activeNote.id
    ? (zh ? "保存中" : "Saving")
    : fileDirty(activeNote.id)
      ? activeSaveFailed ? (zh ? "保存失败" : "Save failed") : (zh ? "待自动保存" : "Auto-save pending")
      : (zh ? "已保存" : "Saved"));
  const readingLabel = reading ? (zh ? "编辑" : "Edit") : (zh ? "阅读预览" : "Reading view");
  const Toolbar = legacy ? "header" : "div";
  const topBar = (!host.sidebar || activeNote) && (
        <Toolbar className={styles.topBar} data-inline={!legacy}>
          <div className={styles.topBarLeft}>
            {!host.sidebar && <button
              type="button"
              aria-expanded={vaultOpen}
              className={`${styles.iconBtn} ${vaultOpen ? styles.iconBtnActive : ""}`}
              onClick={() => setVaultOpen((v) => !v)}
              aria-label={zh ? "切换笔记列表" : "Toggle vault"}
            >
              <PanelLeft size={15} />
            </button>}
            {legacy && activeNote && (
              <input
                type="text"
                aria-label={zh ? "笔记标题" : "Note title"}
                className={styles.titleInput}
                value={activeNote.title}
                onChange={(e) => handleTitleChange(e.target.value)}
              />
            )}
          </div>

          <div className={styles.topBarRight}>
            {vault && activeNote &&
              <span className={styles.saveState} role="status" aria-live="off" data-failed={activeSaveFailed}>{activeSaveState}</span>}
            {activeNote && <button type="button" className={styles.iconBtn} aria-pressed={reading}
              aria-label={readingLabel} title={`${readingLabel} (${modKey}E)`} onClick={toggleReadingMode}>
              {reading ? <Pencil size={15} /> : <BookOpen size={15} />}
            </button>}
            {activeNote && <>{(legacy || modelEnabled) && <div className={styles.ambientStatus} title={modelState === "unavailable"
              ? (zh ? "检查所选模型与 Kernel 的模型服务" : "Check the selected model and the Kernel model provider")
              : statusLabel}>
              <span
                className={`${styles.ambientDot} ${
                  trackStatus === "fast_track"
                    ? styles.ambientDotFast
                    : trackStatus === "slow_track"
                      ? styles.ambientDotSlow
                      : ""
                }`}
              />
              <span>{statusLabel}</span>
            </div>}

            {corrections.length > 0 && <button type="button" ref={correctionsButton}
              className={`${styles.iconBtn} ${correctionsOpen ? styles.iconBtnActive : ""}`}
              aria-label={zh ? "最近校对" : "Recent corrections"} title={zh ? "最近校对" : "Recent corrections"}
              aria-expanded={correctionsOpen} onClick={() => {
                setCorrectionsOpen(value => !value);
                setMarginOpen(false);
              }}><History size={15} /></button>}
            {(modelEnabled || marginSuggestions.length > 0) && (
              <button
                type="button"
                ref={marginButton}
                className={`${styles.iconBtn} ${marginOpen ? styles.iconBtnActive : ""}`}
                aria-label={zh ? "页边建议" : "Margin suggestions"}
                aria-expanded={marginOpen}
                onClick={() => { setShowMoreSuggestions(false); setCorrectionsOpen(false); setMarginOpen(v => !v); }}
              >
                <ListChecks size={14} />
                {marginSuggestions.length > 0 && <span>{marginSuggestions.length}</span>}
              </button>
            )}</>}
          </div>
        </Toolbar>
  );

  const titleActionsMount = host.sidebar?.titleActionsMount;
  const hostedTabs = !legacy && Boolean(titleActionsMount);
  const tabList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = tabList.current;
    const selected = list?.querySelector<HTMLElement>('[data-selected="true"]');
    if (!list || !selected) return;
    const bounds = list.getBoundingClientRect();
    const tab = selected.getBoundingClientRect();
    if (tab.left < bounds.left) list.scrollLeft += tab.left - bounds.left;
    else if (tab.right > bounds.right) list.scrollLeft += tab.right - bounds.right;
  }, [activeNoteId, hostedTabs, tabs]);
  const tabBar = !legacy && (
    <div className={styles.tabStrip} data-hosted={hostedTabs} data-duya-titlebar-fill={hostedTabs || undefined}>
      <div ref={tabList} role="tablist" aria-label={zh ? "笔记标签页" : "Notebook tabs"}>
        {tabs.map(tab => <div key={tab} className={styles.tab} data-selected={tab === activeNoteId}
          onAuxClick={event => {
            if (event.button !== 1) return;
            event.preventDefault();
            closeTab(tab);
          }}
          onContextMenu={tab ? event => {
            event.preventDefault();
            setTabMenu({ path: tab, x: event.clientX, y: event.clientY, trigger: event.currentTarget });
          } : undefined}>
          <button role="tab" aria-selected={tab === activeNoteId} type="button" title={tab || undefined} onClick={() => {
            selection.current++;
            showTab(tab);
          }}>{tab ? notes.find(note => note.id === tab)?.title ?? tab : zh ? "新标签页" : "New tab"}</button>
          {tab && fileDirty(tab) && <span className={styles.dirtyDot} aria-label={zh ? "未保存" : "Unsaved"} title={zh ? "未保存" : "Unsaved"} />}
          <button type="button" aria-label={tab
            ? (zh ? `关闭标签页：${notes.find(note => note.id === tab)?.title ?? tab}` : `Close tab: ${notes.find(note => note.id === tab)?.title ?? tab}`)
            : (zh ? "关闭标签页" : "Close tab")} onClick={() => closeTab(tab)}><X size={13} /></button>
        </div>)}
      </div>
      <button type="button" className={styles.iconBtn} aria-label={zh ? "新建标签页" : "New tab"} onClick={openBlank}><Plus size={16} /></button>
      {topBar}
    </div>
  );

  return (
    <div className={styles.shell} data-vault-inline={!host.sidebar && vaultOpen} data-hosted-titlebar={hostedTabs || undefined} data-theme={host.theme} data-duya-plugin="builtin:duya-notebook"
      onKeyDown={event => {
        if (!event.nativeEvent.isComposing && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "Enter") {
          const view = viewRef.current;
          if (view && !reading && modelEnabled) {
            if (getAiEditSession(view.state)?.phase === "review") {
              event.preventDefault();
              acceptAiEdit(view);
              return;
            }
            const candidates = marginSuggestions.filter(item =>
              item.doc_id === noteId && item.base_rev === revision.current && isInlineCard(item));
            if (candidates.length) {
              event.preventDefault();
              const cursorLine = view.state.doc.lineAt(view.state.selection.main.head).number;
              const nearest = candidates.reduce((best, item) =>
                Math.abs(item.line_number - cursorLine) < Math.abs(best.line_number - cursorLine) ? item : best);
              acceptMarginSuggestion(nearest);
              view.focus();
            }
          }
          return;
        }
        if (event.nativeEvent.isComposing || (!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey) return;
        const key = event.key.toLowerCase();
        if (["f", "h", "e"].includes(key) && activeNote) {
          event.preventDefault();
          if (key === "f") openFind(false);
          else if (key === "h") openFind(true);
          else toggleReadingMode();
          return;
        }
        if (!vault || !["s", "n", "o", "p"].includes(key)) return;
        event.preventDefault();
        if (key === "s") void saveActive();
        else if (key === "n") handleCreateNote();
        else if (key === "p") void openQuickSwitcher();
        else focusFileTree();
      }}>
      {host.sidebar ? vaultSidebar && createPortal(vaultSidebar, host.sidebar.mount) : vaultSidebar}
      {hostedTabs && titleActionsMount && createPortal(tabBar, titleActionsMount)}

      <main className={styles.canvasColumn} data-hosted-titlebar={hostedTabs || undefined}>
        {!hostedTabs && tabBar}
        {(vaultError || activeSaveFailed) && <div className={styles.vaultAlert}>
          <span role="alert">{vaultError || (zh
            ? "未保存：文件可能已在外部修改，或目录不可写。编辑内容仍保留。"
            : "Not saved: the file may have changed outside Notebook or be unwritable. Your draft is still open.")}</span>
          {activeSaveFailed ? <>
            <button type="button" className={styles.marginBtn} onClick={() => void saveRecoveryCopy()} disabled={vaultBusy}>
              {zh ? "另存副本" : "Save a copy"}
            </button>
            <button type="button" className={styles.marginBtn}
              onClick={() => void copyDraft()}>{zh ? "复制草稿" : "Copy draft"}</button>
            <button type="button" className={styles.marginBtn} onClick={() => void reloadActiveFromDisk()} disabled={vaultBusy}>
              {zh ? "重新加载" : "Reload from disk"}
            </button>
          </> : <button type="button" className={styles.iconBtn} aria-label={zh ? "关闭提示" : "Dismiss error"}
            onClick={() => setVaultError("")}><X size={13} /></button>}
        </div>}
        {vaultNotice && <div role="status" className={styles.vaultNotice}>
          <span>{vaultNotice}</span>
          <button type="button" className={styles.iconBtn} aria-label={zh ? "关闭通知" : "Dismiss notice"}
            onClick={() => setVaultNotice("")}><X size={13} /></button>
        </div>}
        {closeConfirmation && <div className={styles.closeConfirmation} role="group"
          aria-label={zh ? "关闭未保存的笔记" : "Close an unsaved note"}
          onKeyDown={event => { if (event.key === "Escape") setCloseConfirmation(undefined); }}>
          <span>{zh ? `「${notes.find(note => note.id === closeConfirmation)?.title ?? closeConfirmation}」还有未保存的改动。`
            : `“${notes.find(note => note.id === closeConfirmation)?.title ?? closeConfirmation}” has unsaved changes.`}</span>
          <button type="button" className={styles.marginBtn} onClick={() => setCloseConfirmation(undefined)}>
            {zh ? "继续编辑" : "Keep editing"}
          </button>
          <button type="button" className={`${styles.marginBtn} ${styles.discardButton}`}
            disabled={savingPath === closeConfirmation} onClick={() => closeTab(closeConfirmation, true)}>
            {zh ? "丢弃并关闭" : "Discard and close"}
          </button>
        </div>}
        {legacy && topBar}

        {fileMenu && <ContextMenu label={zh ? "笔记文件操作" : "Note file actions"} {...fileMenu} onClose={() => setFileMenu(undefined)}>
          <MenuItem disabled={vaultBusy} onClick={() => {
            setFileOperationError("");
            setFileOperation({ path: fileMenu.path, action: "rename", title: fileMenu.path.split("/").at(-1)!.replace(/\.md$/i, "") });
          }}>{zh ? "重命名" : "Rename"}</MenuItem>
          <MenuItem onClick={() => void copyNotePath(fileMenu.path)}>{zh ? "复制路径" : "Copy path"}</MenuItem>
          <MenuSeparator />
          <MenuItem disabled={vaultBusy} onClick={() => {
            setFileOperationError("");
            setFileOperation({ path: fileMenu.path, action: "trash", title: "" });
          }}>{zh ? "删除" : "Delete"}</MenuItem>
        </ContextMenu>}
        {fileOperation && <Dialog
          title={fileOperation.action === "rename" ? (zh ? "重命名笔记" : "Rename note") : (zh ? "删除笔记？" : "Delete note?")}
          closeLabel={zh ? "关闭弹窗" : "Close dialog"} closeDisabled={vaultBusy}
          onClose={() => setFileOperation(undefined)}
          footer={<><Button disabled={vaultBusy} onClick={() => setFileOperation(undefined)}>{zh ? "取消" : "Cancel"}</Button>
            <Button className="duya-dialog-primary" disabled={vaultBusy} onClick={() => void applyFileOperation()}>
              {fileOperation.action === "rename" ? (zh ? "重命名" : "Rename") : (zh ? "移到废纸篓" : "Move to trash")}
            </Button></>}>
          {fileOperation.action === "rename" ? <form onSubmit={event => { event.preventDefault(); void applyFileOperation(); }}>
            <label>{zh ? "新名称" : "New name"}<Input data-duya-dialog-focus disabled={vaultBusy} value={fileOperation.title}
              onChange={event => setFileOperation({ ...fileOperation, title: event.target.value })} /></label>
          </form> : <p>{zh ? `「${fileOperation.path}」将移到笔记库的 .trash 目录，可手动恢复。`
            : `“${fileOperation.path}” will move to the vault’s .trash folder and can be restored manually.`}</p>}
          {fileOperationError && <p role="alert">{fileOperationError}</p>}
        </Dialog>}

        {tabMenu && <ContextMenu label={zh ? "标签页操作" : "Tab actions"} {...tabMenu} onClose={() => setTabMenu(undefined)}>
          <MenuItem onClick={() => closeTab(tabMenu.path)}>{zh ? "关闭标签页" : "Close tab"}</MenuItem>
          {tabs.length > 1 && <MenuItem onClick={() => closeOtherTabs(tabMenu.path)}>{zh ? "关闭其他标签页" : "Close other tabs"}</MenuItem>}
          <MenuSeparator />
          <MenuItem onClick={() => void copyNotePath(tabMenu.path)}>{zh ? "复制路径" : "Copy path"}</MenuItem>
          <MenuItem disabled={vaultBusy} onClick={() => {
            setFileOperationError("");
            setFileOperation({ path: tabMenu.path, action: "rename", title: tabMenu.path.split("/").at(-1)!.replace(/\.md$/i, "") });
          }}>{zh ? "重命名" : "Rename"}</MenuItem>
        </ContextMenu>}
        {quickOpen && <Dialog title={zh ? "快速打开笔记" : "Quick open note"} onClose={() => setQuickOpen(false)}
          closeLabel={zh ? "关闭" : "Close"}>
          <div className={styles.quickOpenBody} onKeyDown={event => {
            if (!quickMatches.length) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setQuickIndex(i => (i + 1) % quickMatches.length);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setQuickIndex(i => (i - 1 + quickMatches.length) % quickMatches.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              const chosen = quickMatches[Math.min(quickIndex, quickMatches.length - 1)];
              if (chosen) { setQuickOpen(false); void openFile(chosen.path); }
            }
          }}>
            <Input data-duya-dialog-focus value={quickQuery}
              placeholder={zh ? "输入文件名或路径过滤…" : "Filter notes by name or path…"}
              aria-label={zh ? "搜索笔记" : "Filter notes"}
              onChange={event => { setQuickQuery(event.target.value); setQuickIndex(0); }} />
            <ul className={styles.quickOpenList} role="listbox" aria-label={zh ? "匹配的笔记" : "Matching notes"}>
              {quickLoading ? <li className={styles.quickOpenEmpty}>{zh ? "正在扫描目录…" : "Scanning vault…"}</li>
                : !quickMatches.length ? <li className={styles.quickOpenEmpty}>{zh ? "没有匹配的笔记" : "No matching notes"}</li>
                : quickMatches.slice(0, 60).map((entry, index) => {
                  const dir = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
                  const selected = index === Math.min(quickIndex, quickMatches.length - 1);
                  return <li key={entry.path}>
                    <button type="button" role="option" aria-selected={selected}
                      className={selected ? styles.quickOpenItemActive : undefined}
                      onClick={() => { setQuickOpen(false); void openFile(entry.path); }}>
                      <FileText size={14} aria-hidden="true" />
                      <span>{entry.name.replace(/\.md$/i, "")}</span>
                      {dir && <small className={styles.recentVaultPath}>{dir}</small>}
                    </button>
                  </li>;
                })}
            </ul>
          </div>
        </Dialog>}
        {vaultChooser && <Dialog title={zh ? "最近打开的笔记库" : "Recent vaults"} onClose={() => setVaultChooser(false)}
          closeLabel={zh ? "关闭" : "Close"} footer={<Button onClick={() => { setVaultChooser(false); void openVault(); }}>
            <FolderOpen size={16} aria-hidden="true" />{zh ? "打开新文件夹…" : "Open new folder…"}
          </Button>}>
          <ul className={styles.recentVaults}>
            {vaultHistory.map(entry => <li key={entry.folder}>
              <Button title={entry.folder} onClick={() => { setVaultChooser(false); void openVault(entry); }}>
                <Folder size={16} aria-hidden="true" />
                <span>{entry.folder.split(/[\\/]/).filter(Boolean).at(-1) ?? entry.folder}</span>
                {entry.folder === vault?.path && <small>{zh ? "当前" : "Current"}</small>}
                <small className={styles.recentVaultPath}>{entry.folder}</small>
              </Button>
            </li>)}
          </ul>
        </Dialog>}

        {!activeNote && !legacy && <div className={styles.emptyCanvas}>
          {!vault ? <>
            {vaultBusy && <p role="status">{zh ? "正在打开笔记库…" : "Opening vault…"}</p>}
            <button type="button" disabled={vaultBusy} onClick={showVaultChooser}><FolderOpen size={16} />{zh ? "打开文件夹作为笔记库" : "Open folder as vault"}</button>
            <button type="button" onClick={() => { const local = loadLocalVault(); setLegacy(true); setNotes(local); setActiveNoteId(local[0]?.id ?? ""); }}>{zh ? "浏览旧本地笔记" : "Browse previous local notes"}</button>
          </> : <>
            <button type="button" disabled={vaultBusy} onClick={handleCreateNote}><Plus size={16} />{zh ? "新建笔记" : "New note"}<kbd>{modKey}N</kbd></button>
            <button type="button" onClick={focusFileTree}><Folder size={16} />{zh ? "从文件树打开" : "Browse files"}<kbd>{modKey}O</kbd></button>
          </>}
        </div>}
        {activeNote && searchOpen && !reading && <div className={styles.searchBar} role="search" aria-label={zh ? "在笔记中查找与替换" : "Find and replace in note"}
          onKeyDown={event => {
            if (event.key === "Escape") { event.stopPropagation(); closeFind(); }
          }}>
          <div className={styles.searchRow}>
            <input ref={searchInputRef} type="text" className={styles.searchInput} value={searchQuery}
              aria-label={zh ? "查找内容" : "Find text"}
              placeholder={zh ? "查找…" : "Find…"}
              onChange={event => { setSearchQuery(event.target.value); setSearchIndex(0); }}
              onKeyDown={event => {
                if (event.key === "Enter") { event.preventDefault(); stepSearchMatch(event.shiftKey ? -1 : 1); }
              }} />
            <span className={styles.searchCount} aria-live="polite">
              {searchMatches.length ? `${activeSearchIndex + 1} / ${searchMatches.length}` : "0 / 0"}
            </span>
            <button type="button" className={`${styles.iconBtn} ${caseSensitive ? styles.iconBtnActive : ""}`}
              aria-pressed={caseSensitive} aria-label={zh ? "区分大小写" : "Match case"} title={zh ? "区分大小写" : "Match case"}
              onClick={() => { setCaseSensitive(value => !value); setSearchIndex(0); }}>Aa</button>
            <button type="button" className={styles.iconBtn} disabled={!searchMatches.length}
              aria-label={zh ? "上一个匹配" : "Previous match"} onClick={() => stepSearchMatch(-1)}><ArrowUp size={13} /></button>
            <button type="button" className={styles.iconBtn} disabled={!searchMatches.length}
              aria-label={zh ? "下一个匹配" : "Next match"} onClick={() => stepSearchMatch(1)}><ArrowDown size={13} /></button>
            <button type="button" className={`${styles.iconBtn} ${replaceOpen ? styles.iconBtnActive : ""}`}
              aria-pressed={replaceOpen} aria-label={zh ? "切换替换" : "Toggle replace"} title={zh ? "替换" : "Replace"}
              onClick={() => setReplaceOpen(value => !value)}><Replace size={13} /></button>
            <button type="button" className={styles.iconBtn} aria-label={zh ? "关闭查找" : "Close find"} onClick={closeFind}><X size={13} /></button>
          </div>
          {replaceOpen && <div className={styles.searchRow}>
            <input type="text" className={styles.searchInput} value={replaceText}
              aria-label={zh ? "替换为" : "Replace with"}
              placeholder={zh ? "替换为…" : "Replace…"}
              onChange={event => setReplaceText(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && searchMatches[activeSearchIndex] && viewRef.current) {
                  event.preventDefault();
                  replaceCurrentMatch(viewRef.current, searchMatches[activeSearchIndex], replaceText);
                }
              }} />
            <button type="button" className={styles.marginBtn} disabled={!searchMatches.length}
              onClick={() => {
                const match = searchMatches[activeSearchIndex];
                if (match && viewRef.current) replaceCurrentMatch(viewRef.current, match, replaceText);
              }}>{zh ? "替换" : "Replace"}</button>
            <button type="button" className={styles.marginBtn} disabled={!searchMatches.length}
              onClick={() => {
                if (viewRef.current) replaceAllMatches(viewRef.current, searchMatches, replaceText);
              }}>{zh ? "全部替换" : "Replace all"}</button>
          </div>}
        </div>}
        {activeNote && <div className={styles.paperScroll} ref={paperScroll} onScroll={event => {
          tabScroll.current.set(activeNote.id, event.currentTarget.scrollTop);
          updateOutline();
        }}>
          <DocumentOutline headings={outline} active={outlineLine ?? outline[0]?.line} jump={jumpToHeading} zh={zh} />
          <div className={styles.paperSheet}>
            <div
              ref={editorContainerRef}
              hidden={reading}
              className={`${styles.editorHost} duya-cm-root`}
              data-duya-selectable="true"
            />
            {reading && <article ref={previewBody} className={styles.reading}><NotebookMarkdown source={activeNote.content} theme={host.theme} zh={zh} resolveLink={resolveLink} /></article>}
          </div>
        </div>}
        {activeNote && wordStats && <footer className={styles.statusBar}>
          <span>{selectionChars > 0
            ? (zh ? `已选 ${selectionChars} / ${wordStats.words} 词` : `${selectionChars} selected · ${wordStats.words} words`)
            : (zh
              ? `${wordStats.words} 词${wordStats.readingMinutes ? ` · 约 ${wordStats.readingMinutes} 分钟` : ""}`
              : `${wordStats.words} words${wordStats.readingMinutes ? ` · ~${wordStats.readingMinutes} min read` : ""}`)}</span>
          {needsModelChoice && <span className={styles.statusHint}>{zh ? "在设置中选择模型以启用 AI" : "Choose a model in Settings for AI"}</span>}
          {!reading && <button type="button" className={styles.statusAction}
            aria-label={zh ? "在笔记中查找" : "Find in note"}
            onClick={() => openFind(false)}>
            <Search size={12} aria-hidden="true" />
            <kbd>{modKey}F</kbd>
          </button>}
        </footer>}

        {hoveredEdit && (
          <div
            data-notebook-revert-pill=""
            className={styles.revertPill}
            style={{ left: hoveredEdit.x, top: hoveredEdit.y }}
            onMouseEnter={() => clearTimeout(hoverHideTimer.current)}
            onMouseLeave={() => setHoveredEdit(null)}
          >
            <span className={styles.revertDiffOld}>{hoveredEdit.originalText}</span>
            <span>→</span>
            <span className={styles.revertDiffNew}>{hoveredEdit.replacementText}</span>
            <button
              type="button"
              className={styles.revertAction}
              onClick={handleRevertHovered}
            >
              {zh ? "还原" : "Revert"}
            </button>
          </div>
        )}
      </main>

      {activeNote && correctionsOpen && corrections.length > 0 && <aside className={styles.marginRail}
        aria-label={zh ? "最近校对" : "Recent corrections"} onKeyDown={event => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          setCorrectionsOpen(false);
          correctionsButton.current?.focus();
        }}>
        <div className={styles.marginHeader}>
          <span>{zh ? "最近校对" : "Recent corrections"}</span>
          <button type="button" className={styles.iconBtn} aria-label={zh ? "关闭校对记录" : "Close correction history"}
            onClick={() => { setCorrectionsOpen(false); correctionsButton.current?.focus(); }}><X size={14} /></button>
        </div>
        <div className={styles.marginList}>
          {corrections.toReversed().map(item => {
            const context = correctionNeighborhood(activeNote.content, item);
            return <div className={styles.marginCard} key={item.id}>
            <p className={styles.correctionContext}>{context.left}<mark>
              {item.replacementText.trim() ? item.replacementText : "␣"}</mark>{context.right}</p>
            <div className={styles.correctionDiff}>
              <del>{item.originalText || (zh ? "无" : "None")}</del>
              <span aria-hidden="true">→</span>
              <ins>{item.replacementText.trim() ? item.replacementText : (zh ? "空格" : "Space")}</ins>
            </div>
              <button type="button" className={styles.marginBtn} onClick={() => restoreCorrection(item.id)}>{zh ? "还原" : "Revert"}</button>
            </div>;
          })}
        </div>
      </aside>}

      {activeNote && marginOpen && (modelEnabled || marginSuggestions.length > 0) && (
        <aside className={styles.marginRail} aria-label={zh ? "页边建议" : "Margin notes"}
          onKeyDown={event => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setMarginOpen(false);
            marginButton.current?.focus();
          }}>
          <div className={styles.marginHeader}>
            <span>{zh ? "页边注" : "Margin Notes"}</span>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => { setMarginOpen(false); marginButton.current?.focus(); }}
              aria-label={zh ? "关闭页边注" : "Close margin notes"}
            >
              <X size={14} />
            </button>
          </div>
          <div className={styles.marginList}>
            {modelEnabled && <div className={styles.marginToolbar}>
              <button type="button" className={styles.marginBtn}
                disabled={!currentCanReview || !handleRef.current || trackStatus === "slow_track"}
                onClick={() => runSlowTrackOrLocal(activeNote.id, true)}>{zh ? "检查全文" : "Review this note"}</button>
              {!reading && <button type="button" className={styles.marginBtn}
                disabled={modelState !== "ready" || !handleRef.current || trackStatus === "fast_track"}
                onClick={polishCurrentParagraph}>{zh ? "润色当前段" : "Polish paragraph"}</button>}
              {modelState === "unavailable" && <button type="button" className={styles.marginBtn}
                onClick={() => {
                  if (handleRef.current) setModelState("ready");
                  else setModelRetry(value => value + 1);
                }}>{zh ? "重试" : "Retry"}</button>}
            </div>}
            {marginSuggestions.length >= 2 && <button type="button" className={styles.marginBtn}
              onClick={dismissAllSuggestions}>{zh ? "全部忽略" : "Dismiss all"}</button>}
            {!sortedSuggestions.length && <p className={styles.marginCardNote} role="status">{reviewHint}</p>}
            {(showMoreSuggestions ? sortedSuggestions : sortedSuggestions.slice(0, 2)).map((item) => {
              const inline = isInlineRewrite(item);
              const firstEdit = inline ? item.patch.edits[0] : undefined;
              const showRationale = inline && item.note.trim() && item.note.trim() !== firstEdit?.replacement?.trim() && item.note.trim() !== firstEdit?.expected_text?.trim();
              return <div key={item.suggestion_id} className={styles.marginCard}>
                <div className={styles.marginCardTitle}>
                  <span>{inline ? (zh ? "行内改写" : "Inline edit") : item.title}</span>
                  <button type="button" className={styles.marginLineBadge}
                    aria-label={zh ? `定位到第 ${item.line_number} 行` : `Go to line ${item.line_number}`}
                    onClick={() => jumpToMarginNote(item)}>L{item.line_number}</button>
                </div>
                {inline ? <>
                  <div className={styles.inlineRewriteDiff}>
                    <del>{firstEdit?.expected_text}</del>
                    <span aria-hidden="true">→</span>
                    <ins>{firstEdit?.replacement || (zh ? "删除此处" : "Remove this text")}</ins>
                  </div>
                  {showRationale && <p className={styles.marginCardNote}>{item.note}</p>}
                </> : <p className={styles.marginCardNote}>{item.note}</p>}
                {item.draft && <p className={styles.marginCardNote}>{item.draft}</p>}
                <div className={styles.marginCardActions}>
                  {(item.patch || item.draft || item.feedback_key) && <button type="button" className={styles.marginBtn}
                    onClick={() => acceptMarginSuggestion(item)}>
                    {item.draft ? (zh ? "替换指令" : "Replace directive") : item.patch ? (zh ? "应用" : "Apply") : (zh ? "有帮助" : "Helpful")}
                  </button>}
                  <button
                    type="button"
                    className={styles.marginBtn}
                    onClick={() => dismissMarginSuggestion(item)}
                  >
                    {zh ? "知道了" : "Dismiss"}
                  </button>
                </div>
              </div>;
            })}
            {sortedSuggestions.length > 2 && <button type="button" className={styles.marginBtn} aria-expanded={showMoreSuggestions}
              onClick={() => setShowMoreSuggestions(open => !open)}>
              {showMoreSuggestions ? (zh ? "收起" : "Show fewer") : (zh ? "显示其余建议" : "Show more suggestions")}
            </button>}
          </div>
        </aside>
      )}
    </div>
  );
}

export const notebookUi: AgentUiPlugin = {
  id: "builtin:duya-notebook",
  name: "Notebook",
  View: NotebookView,
  SettingsView: NotebookSettings,
};

export default notebookUi;
