import { connectHarness } from "@duya-ai/harness-sdk";

const kernel = await connectHarness();
try {
  const boot = await kernel.bootstrap();
  let checkpoint = boot.checkpoint?.cp_seq ?? 0;
  let count = boot.checkpoint?.control_state?.count ?? 0;
  let head = boot.checkpoint?.head_entry_id ?? null;
  while (!kernel.abortSignal.aborted) {
    const message = await kernel.receive();
    if (!message) continue;
    const { kind, text } = message.payload ?? {};
    if (kind !== "echo" && kind !== "echo.with-worker" && kind !== "echo.worker") {
      const parked = await kernel.park({ expectedCheckpointSeq: checkpoint, ackedSeqs: [message.seq] });
      if (parked.parked) break;
      continue;
    }
    let child;
    if (kind === "echo.with-worker") {
      child = await kernel.actors.spawn({
        harness_template: "example-echo-worker",
        grants: [],
        mounts: [],
        initial_message: { kind: "echo.worker", text },
        idempotency_key: `echo-worker-${message.seq}`,
      });
    }
    count++;
    const entryId = `echo-${kernel.actorId}-${count}`;
    const result = await kernel.commit({
      expectedCheckpointSeq: checkpoint,
      ackedSeqs: [message.seq],
      controlState: { count },
      headEntryId: entryId,
      appendEntries: [{
        entry_id: entryId,
        parent_id: head,
        kind: "example.echo",
        data: { text: text ?? null, count, child: child?.child_actor_id ?? null },
      }],
      terminal: kind === "echo.worker",
    });
    checkpoint = result.cp_seq;
    head = entryId;
    if (kind === "echo.worker") break;
    const parked = await kernel.park({ expectedCheckpointSeq: checkpoint, reason: "idle" });
    if (parked.parked) break;
  }
} finally {
  await kernel.close();
}
