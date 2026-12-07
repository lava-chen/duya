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

    case "doc.save": {
      const vfs = createVirtualFsClient(conn);
      await vfs.write(event.doc_id, event.content, { createParents: true });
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

  await emitJournal(conn, state, "notebook.status", { status: "idle" });

  while (!conn.abortSignal.aborted) {
    const msg = await conn.receive({ timeoutMs: 30_000 });
    if (!msg) continue;
    const event = parseEditorEvent(msg.payload);
    if (!event) continue;
    await handleEvent(conn, event, state, inFlightControllers);
  }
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
