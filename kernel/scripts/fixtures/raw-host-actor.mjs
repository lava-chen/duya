import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";

const connection = await connectHarness();
const { checkpoint } = await connection.bootstrap();
let seq = checkpoint?.cp_seq ?? 0;
let head = checkpoint?.head_entry_id ?? null;

while (true) {
  const message = await connection.receive({ timeoutMs: 250 });
  if (!message) {
    const result = await connection.park({ expectedCheckpointSeq: seq, ackedSeqs: [], controlState: {} });
    if (result.parked) break;
    seq = result.cp_seq;
    continue;
  }
  if (message.payload?.operation !== "write_sample") {
    const result = await connection.commit({ expectedCheckpointSeq: seq, ackedSeqs: [message.seq] });
    seq = result.cp_seq;
    continue;
  }

  let outcome;
  try {
    await connection.invoke("/fs", "write", { path: "/workspace/fixture.txt", data: message.payload.value }, {
      idempotencyKey: `fixture-write-${message.seq}`,
    });
    outcome = "written";
  } catch (error) {
    outcome = error.code;
  }
  const entryId = `sample_${message.seq}`;
  const committed = await connection.commit({
    expectedCheckpointSeq: seq,
    controlState: {},
    appendEntries: [{ entry_id: entryId, parent_id: head, kind: "fixture.custom_record", data: { outcome } }],
    headEntryId: entryId,
    ackedSeqs: [message.seq],
  });
  seq = committed.cp_seq;
  head = entryId;
}
await connection.close();
