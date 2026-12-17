import { connectHarness } from "@duya-ai/harness-sdk";

const kernel = await connectHarness();
try {
  await kernel.bootstrap();
  const message = await kernel.receive();
  const id = "result-" + kernel.actorId;
  await kernel.commit({
    expectedCheckpointSeq: 0,
    ackedSeqs: [message.seq],
    appendEntries: Array.from({ length: 64 }, (_, i) => ({ entry_id: id + i, parent_id: i ? id + (i - 1) : null, kind: "profile.result",
      data: { value: message.payload.value + 1, text: "测试".repeat(2048) } })),
    headEntryId: id + 63,
    terminal: true,
  });
} finally {
  await kernel.close();
}
