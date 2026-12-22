#!/usr/bin/env node
import {
  connectHarness,
  createVirtualFsClient,
  type HarnessConnection,
} from "@duya-ai/harness-sdk";
import type { JsonValue } from "@duya-ai/protocol";
import {
  parseEditorEvent,
  WritingMemorySchema,
  type EditorEvent,
  type WritingMemory,
} from "../protocol.js";
import { NotebookScheduler } from "./scheduler.js";
import { requestNotebookReview, requestNotebookSelectionEdit } from "./notebook-model.js";
import { runNeuralReflex } from "./neural-reflex.js";
import { runSelectionEdit } from "./selection-edit.js";
import { runSemanticGardener, SEMANTIC_GARDENER_OUTPUT_SCHEMA } from "./semantic-gardener.js";
import { findMarkdownProtectedRanges } from "./doc-state-mirror.js";
import { runParagraphReflex, runWholeDocGardener } from "./local-reflex.js";

const MEMORY_PATH = ".duya/writing-memory.json";

async function loadMemory(conn: HarnessConnection): Promise<WritingMemory> {
  const vfs = createVirtualFsClient(conn);
  try {
    const raw = await vfs.readText(MEMORY_PATH);
    if (!raw) return { protected_terms: [], reverted_pairs: [] };
    const parsed = WritingMemorySchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Missing or unreadable memory file starts fresh.
  }
  return { protected_terms: [], reverted_pairs: [] };
}

async function saveMemory(conn: HarnessConnection, memory: WritingMemory): Promise<void> {
  const vfs = createVirtualFsClient(conn);
  try {
    await vfs.write(MEMORY_PATH, JSON.stringify(memory, null, 2), {
      createParents: true,
    });
  } catch {
    // Best-effort persistence when /fs is read-only.
  }
}

interface LoopState {
  cpSeq: number;
  memory: WritingMemory;
}

async function emitJournal(
  conn: HarnessConnection,
  state: LoopState,
  eventType: string,
  payload: JsonValue,
): Promise<void> {
  const res = await conn.commit({
    expectedCheckpointSeq: state.cpSeq,
    events: [{ event_type: eventType, payload }],
  });
  state.cpSeq = res.cp_seq;
}

async function handleEvent(
  conn: HarnessConnection,
  event: EditorEvent,
  state: LoopState,
  inFlightControllers: Map<string, AbortController>,
): Promise<void> {
  switch (event.type) {
    case "editor.block_settled": {
      const prevController = inFlightControllers.get(event.block_id);
      if (prevController) {
        prevController.abort();
      }
      const controller = new AbortController();
      inFlightControllers.set(event.block_id, controller);

      await emitJournal(conn, state, "notebook.status", { status: "fast_track" });
      if (controller.signal.aborted) return;

      const patch = runParagraphReflex({
        docId: event.doc_id,
        rev: event.rev,
        blockId: event.block_id,
        targetText: event.target_text,
        protectedTerms: state.memory.protected_terms,
      });

      if (!controller.signal.aborted && patch) {
        await emitJournal(conn, state, "notebook.patch.issued", {
          patch: patch as unknown as JsonValue,
        });
      } else if (!controller.signal.aborted) {
        await emitJournal(conn, state, "notebook.status", { status: "idle" });
      }
      inFlightControllers.delete(event.block_id);
      break;
    }

    case "editor.doc_idle": {
      await emitJournal(conn, state, "notebook.status", { status: "slow_track" });
      const suggestions = runWholeDocGardener(event.doc_id, event.rev, event.full_text);
      for (const suggestion of suggestions) {
        await emitJournal(conn, state, "notebook.margin.added", {
          suggestion: suggestion as unknown as JsonValue,
        });
      }
      if (suggestions.length === 0) {
        await emitJournal(conn, state, "notebook.status", { status: "idle" });
      }
      break;
    }

    case "editor.patch_reverted": {
      const existingIdx = state.memory.reverted_pairs.findIndex(
        (p) => p.original_text === event.original_text && p.ai_text === event.ai_text,
      );
      const nextPairs = [...state.memory.reverted_pairs];
      const nextCount = existingIdx >= 0 ? nextPairs[existingIdx].count + 1 : 1;
      const updatedPair = {
        original_text: event.original_text,
        ai_text: event.ai_text,
        count: nextCount,
        last_seen_at: new Date().toISOString(),
      };
      if (existingIdx >= 0) {
        nextPairs[existingIdx] = updatedPair;
      } else {
        nextPairs.push(updatedPair);
      }
      const nextProtected = state.memory.protected_terms.includes(event.original_text)
        ? state.memory.protected_terms
        : [...state.memory.protected_terms, event.original_text];
      state.memory = {
        protected_terms: nextProtected,
        reverted_pairs: nextPairs,
      };
      await saveMemory(conn, state.memory);
      await emitJournal(conn, state, "notebook.memory.updated", {
        protected_terms: nextProtected,
      });
      break;
    }

    case "vault.file": {
      const from = `/workspace/${event.path}`;
      const parent = (path: string) => path.split("/").slice(0, -1).join("/");
      let ok = false;
      let reason = "invalid_path";
      try {
        const stat = await createVirtualFsClient(conn).stat(from);
        if (!stat?.exists || stat.kind !== "file") throw new Error("not_a_note_file");
        let target: string;
        if (event.action === "rename") {
          if (!event.target || event.target === event.path || parent(event.path) !== parent(event.target)) throw new Error("invalid_destination");
          target = `/workspace/${event.target}`;
        } else {
          const folder = `/workspace/.trash/notebook/${event.id}`;
          const mkdir = await conn.invoke("/fs", "mkdir", { path: folder, recursive: true },
            { idempotencyKey: `notebook-trash-folder:${event.id}`, onTrap: "return_pending" });
          if (mkdir.effect_status !== "settled") throw new Error("trash_directory_unavailable");
          target = `${folder}/${event.path.split("/").at(-1)}`;
        }
        const moved = await conn.invoke("/fs", "rename", { from, to: target, overwrite: false },
          { idempotencyKey: `notebook-vault-file:${event.id}`, onTrap: "return_pending" });
        ok = moved.effect_status === "settled";
        if (!ok) reason = "file_change_not_settled";
      } catch (error) {
        reason = error instanceof Error ? error.message : "file_change_failed";
      }
      await emitJournal(conn, state, "notebook.vault.file", { id: event.id, ok, ...(!ok ? { reason } : {}) });
      break;
    }

    case "doc.save": {
      const vfs = createVirtualFsClient(conn);
      if (!event.guard) {
        await vfs.write(event.doc_id, event.content, { createParents: true });
        break;
      }
      const path = event.doc_id;
      let ok = false;
      let reason = "invalid_path";
      if (/\.md$/i.test(path) && !/[\\\0]/.test(path)
        && path.split("/").every(part => part.length > 0 && part !== "." && part !== ".." && !part.startsWith("."))) {
        try {
          // Use the driver's wire spelling until the published VFS wrapper
          // normalizes its if_absent option to must_not_exist.
          const write = await conn.invoke("/fs", "write", {
            path: `/workspace/${path}`, data: event.content, encoding: "utf8", create_parents: false,
            precondition: event.guard.etag === null
              ? { mode: "must_not_exist" } : { mode: "if_match", etag: event.guard.etag },
          }, { idempotencyKey: `notebook-vault:${event.guard.id}`, onTrap: "return_pending" });
          ok = write.effect_status === "settled";
          if (!ok) reason = "write_not_settled";
        } catch (error) {
          reason = error instanceof Error ? error.message : "write_failed";
        }
      }
      await emitJournal(conn, state, "notebook.vault.saved", { id: event.guard.id, ok, ...(!ok ? { reason } : {}) });
      break;
    }
  }
}

export async function runNotebookHarness(): Promise<void> {
  const conn = await connectHarness();
  const boot = await conn.bootstrap();
  const state: LoopState = {
    cpSeq: boot.checkpoint?.cp_seq ?? 0,
    memory: await loadMemory(conn),
  };
  const inFlightControllers = new Map<string, AbortController>();
  const selectionEditControllers = new Map<string, AbortController>();
  const hasModelGrant = (profile?: string) => !profile || boot.grants.some(grant =>
    grant.resource_pattern === `/models/${profile}` && grant.actions.includes("complete")
    && grant.policy === "allow" && grant.revoked_at_ms === null
    && (grant.expires_at_ms === null || grant.expires_at_ms > Date.now()));
  const scheduler = new NotebookScheduler(async (event, signal) => {
    if (!hasModelGrant(event.model_profile)) {
      return { suggestions: [], unavailable: true };
    }
    if (event.tier === "fast") {
      return runNeuralReflex(event, (input, abort) => requestNotebookReview(conn, "fast", input, abort, event.request_id, event.model_profile), signal);
    }
    const lines = event.snapshot.split("\n");
    const ranges = findMarkdownProtectedRanges(event.snapshot);
    let offset = 0;
    const focus = lines.findIndex(line => {
      const from = offset;
      offset += line.length + 1;
      return /^\s*(?:\/\/ai|\?\?)\s+\S/.test(line) && !ranges.some(range => range.from < offset - 1 && range.to > from);
    });
    const prefixLines = lines.slice(0, Math.floor(lines.length / 2));
    const suggestions = await runSemanticGardener({ docId: event.doc_id, rev: event.rev, fullText: event.snapshot,
      profile: { version: 1, evidence: [], dismissals: [], promoted: event.preferred_review_kinds ?? [] },
      stableDocumentPrefix: prefixLines.length ? `${prefixLines.join("\n")}\n` : undefined,
      protectedTerms: event.protected_terms,
      intent: focus < 0 ? { kind: "review" } : { kind: "inline_draft", lineNumber: focus + 1, anchor: lines[focus] },
    }, async (messages, abort, prefix) => JSON.stringify(await requestNotebookReview(conn, "slow", {
      system: messages[0].content, prefix, text: messages[1].content, schema: SEMANTIC_GARDENER_OUTPUT_SCHEMA,
    }, abort, event.request_id, event.model_profile)), signal);
    return { suggestions: suggestions.map(item => ({ ...item, anchor: lines[item.line_number - 1],
      category: item.kind, draft: item.inline_draft })) };
  });
  let journal = Promise.resolve();
  const serial = (action: () => Promise<void>) => {
    const next = journal.then(action);
    journal = next.catch(() => {});
    return next;
  };
  await emitJournal(conn, state, "notebook.status", { status: "idle" });
  while (!conn.abortSignal.aborted) {
    const msg = await conn.receive({ timeoutMs: 30_000 });
    if (!msg) continue;
    const event = parseEditorEvent(msg.payload);
    // Audits are tied to a live editor snapshot; do not replay stale requests after restart.
    await serial(async () => {
      const result = await conn.commit({ expectedCheckpointSeq: state.cpSeq, ackedSeqs: [msg.seq] });
      state.cpSeq = result.cp_seq;
    });
    if (!event || (event.type === "vault.file" && msg.sender.kind !== "client")) continue;
    if (event.type === "editor.cancel_audit") scheduler.cancel(event.request_id);
    else if (event.type === "editor.cancel_selection_edit") {
      selectionEditControllers.get(event.request_id)?.abort();
      selectionEditControllers.delete(event.request_id);
    } else if (event.type === "editor.selection_edit") {
      for (const prev of selectionEditControllers.values()) prev.abort();
      selectionEditControllers.clear();
      const controller = new AbortController();
      selectionEditControllers.set(event.request_id, controller);
      const signal = AbortSignal.any([conn.abortSignal, controller.signal]);
      if (!hasModelGrant(event.model_profile)) {
        selectionEditControllers.delete(event.request_id);
        await serial(() => emitJournal(conn, state, "notebook.selection_edit.completed", {
          request_id: event.request_id,
          unavailable: true,
        } as unknown as JsonValue));
      } else {
        void runSelectionEdit(
          event,
          (input, abort) => requestNotebookSelectionEdit(conn, input, abort, event.request_id, event.model_profile),
          signal,
        ).then(result => {
          if (controller.signal.aborted || conn.abortSignal.aborted) return;
          return serial(() => emitJournal(conn, state, "notebook.selection_edit.completed", result as unknown as JsonValue));
        }).finally(() => {
          if (selectionEditControllers.get(event.request_id) === controller) {
            selectionEditControllers.delete(event.request_id);
          }
        }).catch(() => {});
      }
    } else if (event.type === "editor.audit") {
      void scheduler.submit(event, conn.abortSignal).then(result => {
        if (result) return serial(() => emitJournal(conn, state, "notebook.audit.completed", result as unknown as JsonValue));
      }).catch(() => {});
    } else await serial(() => handleEvent(conn, event, state, inFlightControllers));
  }
  await journal;
}

const isEntrypoint =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isEntrypoint) {
  runNotebookHarness().catch((err) => {
    process.stderr.write(
      `[duya-notebook] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
