import { connectHarness } from "@duya-ai/harness-sdk";
const harness = await connectHarness();
try {
  const boot = await harness.bootstrap();
  let checkpoint = boot.checkpoint?.cp_seq ?? 0;
  let count = boot.checkpoint?.control_state?.count ?? 0;
  const queued=[];
  while (!harness.abortSignal.aborted) {
    const message = queued.shift() ?? await harness.receive({ timeoutMs: 4000 });
    if (message) {
      const text=String(message.payload?.text ?? message.payload?.prompt ?? "");
      const result=await harness.commit({ expectedCheckpointSeq:checkpoint,ackedSeqs:[message.seq],
        controlState:{count:++count},events:[{event_type:"assistant.message",payload:{text:`echo ${count}: ${text}`}}] });
      checkpoint=result.cp_seq;
    }
    if(queued.length)continue;
    const parked=await harness.park({expectedCheckpointSeq:checkpoint,reason:"idle"});
    checkpoint=parked.cp_seq;
    if (parked.parked) break;
    queued.push(...parked.next_messages);
  }
} finally { await harness.close(); }
