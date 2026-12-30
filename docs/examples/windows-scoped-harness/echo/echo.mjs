import { connectHarness } from "@duya-ai/harness-sdk";
const harness = await connectHarness();
try {
  const boot = await harness.bootstrap();
  let checkpoint = boot.checkpoint?.cp_seq ?? 0;
  let count = boot.checkpoint?.control_state?.count ?? 0;
  while (!harness.abortSignal.aborted) {
    const message = await harness.receive({ timeoutMs: 4000 });
    if (message) {
      const text=String(message.payload?.text ?? message.payload?.prompt ?? "");
      const result=await harness.commit({ expectedCheckpointSeq:checkpoint,ackedSeqs:[message.seq],
        controlState:{count:++count},events:[{event_type:"assistant.message",payload:{text:`echo ${count}: ${text}`}}] });
      checkpoint=result.cp_seq;
    }
    const parked=await harness.park({expectedCheckpointSeq:checkpoint,reason:"idle"});
    if (parked.parked) break;
  }
} finally { await harness.close(); }
