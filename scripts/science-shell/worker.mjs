import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { connectHarness } from "../../sdk/typescript/packages/harness-sdk/index.mjs";
import { createBashTool, createBashStatusTool, createBashStopTool } from "../../agents/coding/dist/engine/tools/bash.js";

const kernel = await connectHarness();
const boot = await kernel.bootstrap();
const message = await kernel.receive();
const mode = message.payload.mode;

const commands = {
  clean: "/usr/bin/python3 -u train.py --epochs 12 --checkpoint clean.json",
  failure: "/usr/bin/python3 -u train.py --epochs 12 --checkpoint failure.json --fail-at 4",
  cancel: "/usr/bin/python3 -u train.py --epochs 30 --delay 0.3 --checkpoint resumed.json",
  resume: "/usr/bin/python3 -u train.py --epochs 12 --checkpoint resumed.json --resume",
};
const call = (tool, input, id) => tool.execute(input, { kernel, idempotencyKey: id });
const shell = createBashTool();
const status = createBashStatusTool();
try {
  assert.ok(Object.hasOwn(commands, mode));
  const launched = await call(shell, { command: commands[mode], background: true }, "train");
  assert.equal(launched.ok, true, JSON.stringify(launched));
  const jobId = launched.output.job_id;
  assert.match(jobId, /^job_/);
  let cursor = 0;
  let stdoutRemainder = "";
  let stderr = "";
  const records = [];
  const liveEpochs = [];
  let cancelled = false;
  let snapshot;
  for (let i = 0; i < 350; i++) {
    const polled = await call(status, { job_id: jobId, cursor }, `inspect-${i}`);
    assert.equal(polled.ok, true, JSON.stringify(polled));
    snapshot = polled.output;
    assert.equal(snapshot.log_gap, false, "unexpected gap in short synthetic training log");
    assert.notEqual(snapshot.chunk_truncated, true);
    for (const chunk of snapshot.chunks) {
      assert.equal(chunk.seq, cursor + 1, "chunks must be incremental and never replayed");
      cursor = chunk.seq;
      if (chunk.stream === "stderr") {
        stderr += chunk.text;
        continue;
      }
      stdoutRemainder += chunk.text;
      const lines = stdoutRemainder.split("\n");
      stdoutRemainder = lines.pop();
      for (const line of lines) {
        const record = JSON.parse(line);
        records.push(record);
        if (snapshot.status === "running" && record.event === "epoch") liveEpochs.push(record.epoch);
      }
    }
    assert.equal(cursor, snapshot.next_seq);
    if (mode === "cancel" && !cancelled && liveEpochs.includes(3)) {
      const response = await call(createBashStopTool(), { job_id: jobId }, "stop");
      assert.equal(response.ok, true, JSON.stringify(response));
      cancelled = true;
    }
    // The terminal status can arrive before the last cursor page was read.
    if (snapshot.status !== "running" && snapshot.chunks.length === 0) break;
    await delay(20);
  }
  assert.notEqual(snapshot.status, "running", "training did not reach a terminal state");
  assert.ok(liveEpochs.length > 0, "no actual epoch observed while training was still running");
  assert.equal(stdoutRemainder, "");
  assert.equal(cancelled, mode === "cancel");
  const id = `science-${kernel.actorId}`;
  await kernel.commit({
    expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0,
    ackedSeqs: [message.seq],
    terminal: true,
    headEntryId: id,
    appendEntries: [{ entry_id: id, parent_id: null, kind: "science.result", data: {
      mode, jobId, liveEpochs, stderr, records, status: snapshot.status, exitCode: snapshot.result?.exit_code ?? null,
    } }],
  });
} finally {
  await kernel.close();
}
