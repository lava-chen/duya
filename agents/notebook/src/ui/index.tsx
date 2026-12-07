import "katex/dist/katex.min.css";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { type ChangeDesc, EditorState, Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { AgentUiPlugin, HostContext } from "@duya/ui";
import type { OpenSessionHandle } from "@duya/plugin/session";
import type { JsonValue } from "@duya-ai/protocol";
import { PanelLeft, Plus, Sparkles, X } from "lucide-react";
import { runParagraphReflex, runWholeDocGardener } from "../engine/local-reflex.js";
import {
  notebookPresentation,
  type GardenerTrackStatus,
  type NotebookSessionProjection,
} from "../presentation.js";
import type { GardenerPatch, MarginSuggestion, NotebookNote, WritingMemory } from "../protocol.js";
import {
  applyGardenerPatchToView,
  createHotColdZonePlugin,
  displayMathField,
  gardenerOrigin,
  livePreviewPlugin,
  removeShimmerEffect,
  shimmerField,
  type BlockSettlePayload,
  type RevisionRecord,
} from "./cm-live-preview.js";
import styles from "./notebook.module.css";
import {
  loadLocalMemory,
  loadLocalVault,
  saveLocalMemory,
  saveLocalVault,
} from "./vault-store.js";

interface HoveredEdit {
  readonly patchId: string;
  readonly blockId: string;
  readonly originalText: string;
  readonly replacementText: string;
  readonly x: number;
  readonly y: number;
}

export function NotebookView({ host }: { host: HostContext }) {
  const [notes, setNotes] = useState<NotebookNote[]>(() => loadLocalVault());
  const [activeNoteId, setActiveNoteId] = useState<string>(() => loadLocalVault()[0]?.id ?? "");
  const [memory, setMemory] = useState<WritingMemory>(() => loadLocalMemory());
  const [vaultOpen, setVaultOpen] = useState(true);
  const [marginOpen, setMarginOpen] = useState(false);
  const [trackStatus, setTrackStatus] = useState<GardenerTrackStatus>("idle");
  const [marginSuggestions, setMarginSuggestions] = useState<MarginSuggestion[]>([]);
  const [hoveredEdit, setHoveredEdit] = useState<HoveredEdit | null>(null);

  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const revHistoryRef = useRef<RevisionRecord[]>([]);
  const blockStartByPatchRef = useRef<Map<string, number>>(new Map());
  const userLockedBlocksRef = useRef<Set<string>>(new Set());
  const memoryRef = useRef<WritingMemory>(memory);
  memoryRef.current = memory;

  const sessionClient = useMemo(
    () => host.sessions.withPresentation(notebookPresentation),
    [host.sessions],
  );
  const handleRef = useRef<OpenSessionHandle<NotebookSessionProjection> | null>(null);

  const activeNote = useMemo(
    () => notes.find((n) => n.id === activeNoteId) ?? notes[0],
    [notes, activeNoteId],
  );

  // Persist local vault & memory
  useEffect(() => {
    saveLocalVault(notes);
  }, [notes]);

  useEffect(() => {
    saveLocalMemory(memory);
  }, [memory]);

  // Attach to an existing duya.notebook/v1 Kernel session if available
  useEffect(() => {
    let disposed = false;
    let unsub: (() => void) | undefined;
    let closeHandle: (() => Promise<void>) | undefined;
    let lastProcessedPatchCount = 0;

    void sessionClient
      .listSessionSummaries()
      .then(async (list) => {
        if (disposed) return;
        const nb = list.find((s) => s.protocol === "duya.notebook/v1");
        if (!nb) return;
        const handle = await sessionClient.openSession(nb.actorId);
        if (disposed) {
          void handle.close();
          return;
        }
        handleRef.current = handle;
        closeHandle = () => handle.close();
        unsub = handle.store.subscribe(() => {
          const snap = handle.store.getSnapshot();
          setTrackStatus(snap.trackStatus);
          if (snap.marginSuggestions.length > 0) {
            setMarginSuggestions([...snap.marginSuggestions]);
          }
          if (snap.patches.length > lastProcessedPatchCount) {
            const newPatches = snap.patches.slice(lastProcessedPatchCount);
            lastProcessedPatchCount = snap.patches.length;
            const view = viewRef.current;
            if (view) {
              for (const patch of newPatches) {
                const startPos = blockStartByPatchRef.current.get(patch.patch_id);
                if (startPos !== undefined) {
                  applyGardenerPatchToView({
                    view,
                    patch,
                    blockStartAtBaseRev: startPos,
                    revHistory: revHistoryRef.current,
                    userLockedBlocks: userLockedBlocksRef.current,
                  });
                }
              }
            }
          }
        });
      })
      .catch(() => {});

    return () => {
      disposed = true;
      handleRef.current = null;
      unsub?.();
      void closeHandle?.();
    };
  }, [sessionClient]);

  const applyPatchOrLocal = useCallback(
    (payload: BlockSettlePayload, docId: string) => {
      const view = viewRef.current;
      if (!view) return;
      if (userLockedBlocksRef.current.has(payload.blockId)) return;

      const handle = handleRef.current;
      if (handle) {
        const expectedPatchId = `reflex-${docId}-${payload.rev}-${payload.blockId}`;
        blockStartByPatchRef.current.set(expectedPatchId, payload.blockStartPos);
        setTrackStatus("fast_track");
        void handle.send({
          type: "editor.block_settled",
          doc_id: docId,
          rev: payload.rev,
          block_id: payload.blockId,
          prev_blocks: payload.prevBlocks,
          target_text: payload.targetText,
        } as unknown as JsonValue);
        return;
      }

      // Local fast-track reflex when running standalone without an active Kernel session
      setTrackStatus("fast_track");
      const patch: GardenerPatch | null = runParagraphReflex({
        docId,
        rev: payload.rev,
        blockId: payload.blockId,
        targetText: payload.targetText,
        protectedTerms: memoryRef.current.protected_terms,
      });
      if (patch) {
        applyGardenerPatchToView({
          view,
          patch,
          blockStartAtBaseRev: payload.blockStartPos,
          revHistory: revHistoryRef.current,
          userLockedBlocks: userLockedBlocksRef.current,
        });
      }
      setTimeout(() => setTrackStatus("idle"), 350);
    },
    [],
  );

  const runSlowTrackOrLocal = useCallback(
    (rev: number, fullText: string, docId: string) => {
      const handle = handleRef.current;
      if (handle) {
        setTrackStatus("slow_track");
        void handle.send({
          type: "editor.doc_idle",
          doc_id: docId,
          rev,
          full_text: fullText,
        } as unknown as JsonValue);
        return;
      }

      setTrackStatus("slow_track");
      const suggestions = runWholeDocGardener(docId, rev, fullText);
      if (suggestions.length > 0) {
        setMarginSuggestions(suggestions);
        setMarginOpen(true);
      }
      setTimeout(() => setTrackStatus("idle"), 500);
    },
    [],
  );

  // Mount CodeMirror 6 instance per active note
  useEffect(() => {
    const container = editorContainerRef.current;
    if (!container || !activeNote) return;

    revHistoryRef.current = [];
    userLockedBlocksRef.current.clear();
    blockStartByPatchRef.current.clear();
    setHoveredEdit(null);
    setMarginSuggestions([]);

    const noteId = activeNote.id;

    const zonePlugin = createHotColdZonePlugin({
      onRevisionChange(rev: number, changes: ChangeDesc) {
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
        applyPatchOrLocal(payload, noteId);
      },
      onDocIdle(rev, fullText) {
        runSlowTrackOrLocal(rev, fullText, noteId);
      },
      onCursorEnterBlock() {
        setHoveredEdit(null);
      },
    });

    const state = EditorState.create({
      doc: activeNote.content,
      extensions: [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        markdown(),
        EditorView.lineWrapping,
        shimmerField,
        displayMathField,
        livePreviewPlugin,
        zonePlugin,
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    const handleMouseOver = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const shimmerEl = target?.closest?.(".duya-gardener-shimmer") as HTMLElement | null;
      if (!shimmerEl) return;
      const patchId = shimmerEl.dataset.patchId;
      const blockId = shimmerEl.dataset.blockId;
      const originalText = shimmerEl.dataset.orig;
      const replacementText = shimmerEl.dataset.repl;
      if (!patchId || !blockId || originalText === undefined || replacementText === undefined) {
        return;
      }
      const rect = shimmerEl.getBoundingClientRect();
      setHoveredEdit({
        patchId,
        blockId,
        originalText,
        replacementText,
        x: rect.left,
        y: Math.max(8, rect.top - 36),
      });
    };

    container.addEventListener("mouseover", handleMouseOver);

    return () => {
      container.removeEventListener("mouseover", handleMouseOver);
      view.destroy();
      viewRef.current = null;
    };
    // Re-create editor only when switching notes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNote?.id]);

  const handleRevertHovered = () => {
    const view = viewRef.current;
    if (!view || !hoveredEdit || !activeNote) return;

    const docText = view.state.doc.toString();
    const idx = docText.indexOf(hoveredEdit.replacementText);
    if (idx !== -1) {
      view.dispatch({
        changes: {
          from: idx,
          to: idx + hoveredEdit.replacementText.length,
          insert: hoveredEdit.originalText,
        },
        effects: removeShimmerEffect.of(hoveredEdit.patchId),
        annotations: [
          gardenerOrigin.of("duya-gardener"),
          Transaction.addToHistory.of(false),
        ],
      });
    }

    userLockedBlocksRef.current.add(hoveredEdit.blockId);

    setMemory((prev) => {
      const nextTerms = prev.protected_terms.includes(hoveredEdit.originalText)
        ? prev.protected_terms
        : [...prev.protected_terms, hoveredEdit.originalText];
      return {
        protected_terms: nextTerms,
        reverted_pairs: [
          ...prev.reverted_pairs,
          {
            original_text: hoveredEdit.originalText,
            ai_text: hoveredEdit.replacementText,
            count: 1,
            last_seen_at: new Date().toISOString(),
          },
        ],
      };
    });

    if (handleRef.current) {
      void handleRef.current.send({
        type: "editor.patch_reverted",
        doc_id: activeNote.id,
        patch_id: hoveredEdit.patchId,
        block_id: hoveredEdit.blockId,
        original_text: hoveredEdit.originalText,
        ai_text: hoveredEdit.replacementText,
      } as unknown as JsonValue);
    }

    setHoveredEdit(null);
  };

  const handleCreateNote = () => {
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

  const dismissMarginSuggestion = (id: string) => {
    setMarginSuggestions((prev) => prev.filter((s) => s.suggestion_id !== id));
  };

  const zh = host.locale.toLowerCase().startsWith("zh");
  const statusLabel =
    trackStatus === "fast_track"
      ? zh
        ? "整理段落"
        : "Polishing"
      : trackStatus === "slow_track"
        ? zh
          ? "巡检全文"
          : "Reviewing"
        : zh
          ? "就绪"
          : "Ambient";

  return (
    <div className={styles.shell} data-duya-plugin="builtin:duya-notebook">
      {vaultOpen && (
        <aside className={styles.vaultRail} aria-label="Vault notes">
          <div className={styles.vaultHeader}>
            <span>{zh ? "笔记库" : "Vault"}</span>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={handleCreateNote}
              title={zh ? "新建笔记" : "New note"}
              aria-label={zh ? "新建笔记" : "New note"}
            >
              <Plus size={14} />
            </button>
          </div>
          <div className={styles.vaultList}>
            {notes.map((note) => (
              <button
                key={note.id}
                type="button"
                className={`${styles.vaultItem} ${
                  note.id === activeNote?.id ? styles.vaultItemActive : ""
                }`}
                onClick={() => setActiveNoteId(note.id)}
              >
                <span className={styles.vaultItemTitle}>{note.title || note.id}</span>
              </button>
            ))}
          </div>
          <div className={styles.vaultFooter}>
            <span>{zh ? "保护词表" : "Protected"}</span>
            <span>{memory.protected_terms.length}</span>
          </div>
        </aside>
      )}

      <main className={styles.canvasColumn}>
        <header className={styles.topBar}>
          <div className={styles.topBarLeft}>
            <button
              type="button"
              className={`${styles.iconBtn} ${vaultOpen ? styles.iconBtnActive : ""}`}
              onClick={() => setVaultOpen((v) => !v)}
              aria-label={zh ? "切换笔记列表" : "Toggle vault"}
            >
              <PanelLeft size={15} />
            </button>
            {activeNote && (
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
            <div className={styles.ambientStatus} title={statusLabel}>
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
            </div>

            {marginSuggestions.length > 0 && (
              <button
                type="button"
                className={`${styles.iconBtn} ${marginOpen ? styles.iconBtnActive : ""}`}
                onClick={() => setMarginOpen((v) => !v)}
              >
                <Sparkles size={13} />
                <span>{marginSuggestions.length}</span>
              </button>
            )}
          </div>
        </header>

        <div className={styles.paperScroll}>
          <div className={styles.paperSheet}>
            <div
              ref={editorContainerRef}
              className={`${styles.editorHost} duya-cm-root`}
              data-duya-selectable="true"
            />
          </div>
        </div>

        {hoveredEdit && (
          <div
            className={styles.revertPill}
            style={{ left: hoveredEdit.x, top: hoveredEdit.y }}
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

      {marginOpen && marginSuggestions.length > 0 && (
        <aside className={styles.marginRail} aria-label={zh ? "页边建议" : "Margin notes"}>
          <div className={styles.marginHeader}>
            <span>{zh ? "页边注" : "Margin Notes"}</span>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => setMarginOpen(false)}
              aria-label={zh ? "关闭页边注" : "Close margin notes"}
            >
              <X size={14} />
            </button>
          </div>
          <div className={styles.marginList}>
            {marginSuggestions.map((item) => (
              <div key={item.suggestion_id} className={styles.marginCard}>
                <div className={styles.marginCardTitle}>
                  <span>{item.title}</span>
                  <span className={styles.marginLineBadge}>L{item.line_number}</span>
                </div>
                <p className={styles.marginCardNote}>{item.note}</p>
                <div className={styles.marginCardActions}>
                  <button
                    type="button"
                    className={styles.marginBtn}
                    onClick={() => dismissMarginSuggestion(item.suggestion_id)}
                  >
                    {zh ? "知道了" : "Dismiss"}
                  </button>
                </div>
              </div>
            ))}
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
};

export default notebookUi;
