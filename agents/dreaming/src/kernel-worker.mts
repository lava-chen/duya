import { connectHarness, createVirtualFsClient, type HarnessConnection } from "@duya-ai/harness-sdk";
import { randomUUID } from "node:crypto";
import type { JsonValue } from "@duya-ai/protocol";
import { DeterministicExtractor, runExtractor, windowDigest } from "./extract.mts";
import { CANDIDATE_KIND, decodeSnapshot, FAILURE_KIND, runKey, sealResult, SNAPSHOT_LIMIT, SNAPSHOT_PATH, validateResult } from "./kernel-contract.mts";
import { fields } from "./model.mts";
import type { WindowResult } from "./store.mts";

type Work = { run_key: string; next: number; results: WindowResult[] };
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

async function snapshot(kernel: HarnessConnection): Promise<unknown> {
  const fs = createVirtualFsClient(kernel);
  const chunks: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const chunk = await fs.read(SNAPSHOT_PATH, { offset, maxBytes: 64 * 1024, encoding: "base64" });
    const bytes = Buffer.from(chunk.data, "base64");
    offset += bytes.length;
    if (bytes.length !== chunk.bytesRead || offset > SNAPSHOT_LIMIT || (!chunk.eof && !bytes.length)) {
      throw new Error("Invalid snapshot size");
    }
    chunks.push(bytes);
    if (chunk.eof) break;
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function run(kernel: HarnessConnection): Promise<void> {
  const boot = await kernel.bootstrap();
  let cp = boot.checkpoint?.cp_seq ?? 0;
  const head = boot.checkpoint?.head_entry_id ?? null;
  const previous = boot.checkpoint?.control_state;
  try {
    let messageSeq: number | undefined;
    let payload = previous;
    if (!previous || typeof previous !== "object" || !("run_key" in previous)) {
      for (;;) {
        let message = await kernel.receive({ timeoutMs: 250 });
        if (!message) {
          const result = await kernel.park({ expectedCheckpointSeq: cp, reason: "awaiting-dream-run" });
          if (result.parked) return;
          cp = result.cp_seq;
          // park marks these rows delivered in this epoch; receive() will not return them again.
          message = result.next_messages?.find(item => item.priority === "normal") ?? null;
        }
        if (message?.priority === "normal" && message.payload) {
          payload = message.payload; messageSeq = message.seq; break;
        }
        if (kernel.abortSignal.aborted || message?.priority === "control") throw new Error("Dreaming cancelled");
      }
    }
    const work = fields(payload, "run");
    const input = decodeSnapshot(await snapshot(kernel));
    const key = runKey(input);
    const extractor = new DeterministicExtractor();
    if (work.run_key !== key || input.extractor_version !== extractor.version) throw new Error("Snapshot/run binding mismatch");
    const next = messageSeq === undefined ? work.next : 0;
    const prior = messageSeq === undefined ? work.results : [];
    if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 0 || next > input.windows.length || !Array.isArray(prior)) {
      throw new Error("Invalid Dreaming checkpoint");
    }
    const results = validateResult({ format: CANDIDATE_KIND, run_key: key, results: prior }, key, input.windows.slice(0, next));
    const state: Work = { run_key: key, next, results };
    if (messageSeq !== undefined) {
      cp = (await kernel.commit({ expectedCheckpointSeq: cp, controlState: json(state), ackedSeqs: [messageSeq] })).cp_seq;
    }
    while (state.next < input.windows.length) {
      if (kernel.abortSignal.aborted) throw new Error("Dreaming cancelled");
      const window = input.windows[state.next]!;
      results.push({ window_digest: windowDigest(window), drafts: runExtractor(extractor, window) });
      sealResult(key, results);
      state.next++;
      cp = (await kernel.commit({ expectedCheckpointSeq: cp, controlState: json(state),
        events: [{ event_type: "dreaming.window_done", payload: { next: state.next } }] })).cp_seq;
    }
    const entryId = `e_${randomUUID()}`;
    await kernel.commit({ expectedCheckpointSeq: cp, terminal: true, headEntryId: entryId,
      controlState: { run_key: key, done: true },
      appendEntries: [{ entry_id: entryId, parent_id: head, kind: CANDIDATE_KIND,
        data: json(sealResult(key, results)) }] });
  } catch (error) {
    const entryId = `e_${randomUUID()}`;
    const reason = String(error instanceof Error ? error.message : error).includes("exceeds") ? "LIMIT" : "WORKER_FAILED";
    await kernel.commit({ expectedCheckpointSeq: cp, terminal: true, headEntryId: entryId,
      appendEntries: [{ entry_id: entryId, parent_id: head, kind: FAILURE_KIND, data: { reason } }] });
  }
}

const kernel = await connectHarness();
try { await run(kernel); } finally { await kernel.close(); }
