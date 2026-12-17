import { connectHarness } from "@duya-ai/harness-sdk";
import { createKernelLiveSession } from "../dist/engine/realtime/kernel-session.js";

const conn = await connectHarness();
const boot = await conn.bootstrap();
const message = await conn.receive({ timeoutMs: 5000 });
const { mode, realtimeResource, generationResource } = message.payload;

let resolveText;
let rejectText;
const text = new Promise((resolve, reject) => { resolveText = resolve; rejectText = reject; });
const deadline = setTimeout(() => rejectText(new Error("Live output not received")), 5000);
const route = createKernelLiveSession({
  conn, mode, realtimeResource, generationResource, interaction: "observe",
  output: { onTextDelta: resolveText, onError: rejectText },
});

let stage = "open";
try {
  await route.coordinator.start();
  stage = "turn";

  if (mode !== "standard") {
    route.coordinator.sendVideoFrame(Buffer.from([255,216,1,255,217]).toString("base64"));
    route.coordinator.sendAudioChunk(Buffer.from([1,0,2,0]).toString("base64"));
  }
  route.coordinator.sendUserText("hello");
  const observed = await text;
  stage = "plan";
  const planned = route.mode === "hybrid" ? await route.generatePlan({ messages: [
    { role: "user", content: [{ type: "text", text: "plan" }] },
  ] }) : undefined;
  await route.coordinator.stop();
  const entry_id = "live-integration-" + conn.actorId;
  await conn.commit({ expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [message.seq],
    headEntryId: entry_id, terminal: true,
    appendEntries: [{ entry_id, parent_id: null, kind: "fixture.live.result",
      data: { observed, ...(planned && { planned }), hasDesktopLease: Boolean(route.coordinator.currentLease) } }] });
} catch (error) {
  const entry_id = "live-integration-failure-" + conn.actorId;
  await conn.commit({ expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [message.seq],
    headEntryId: entry_id, terminal: true,
    appendEntries: [{ entry_id, parent_id: null, kind: "fixture.live.failure",
      data: { stage, detail: error instanceof Error ? error.message : String(error), code: error?.code ?? null } }] });
} finally {
  clearTimeout(deadline);
  await route.coordinator.stop();
  await conn.close();
}
