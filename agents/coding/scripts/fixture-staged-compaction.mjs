import assert from "node:assert/strict";
import { connectHarness } from "@duya-ai/harness-sdk";
import { runHarnessShell } from "../dist/engine/runtime/index.js";
import { projectCodingMessages } from "../dist/engine/context/projector.js";
import { deferStagedCompaction, maybeStageCompaction, tryInstallStagedCompaction } from "../dist/engine/context/staged-compaction.js";
import { setTimeout as delay } from "node:timers/promises";

const policy = { contextWindow: 8_000, maxWorkingTokens: 3_200, summaryMaxTokens: 250,
  summaryChunkRatio: 1, keepRecentSteps: 2, pinnedUserMessageTokens: 180 };
const kernel = await connectHarness();
await runHarnessShell(kernel, {
  initialState: () => ({ modelProfile: "default", compactionEpoch: 0 }),
  async onMessage(message, rt) {
    const verb = (size) => "user context ".repeat(size);
    const seed = Array.from({ length: 14 }, (_, i) => {
      const assistant = i % 2 === 1;
      const kind = assistant ? "conversation.assistant_turn" : "conversation.user_msg";
      return { kind, data: { kind, content: [{ type: "text", text: verb(assistant ? 63 : 55) }] } };
    });
    await rt.commit({ ackedSeqs: [message.seq], appendEntries: seed });
    const originalHead = rt.headEntryId;
    const entries = await rt.readEntries();
    const view = { entries, policy, fixedTokens: 200 };
    const originalProjection = JSON.stringify(projectCodingMessages(entries));
    await maybeStageCompaction(rt, view);
    assert.equal(rt.state.stagedCompaction?.state, "running");
    assert.equal(rt.headEntryId, originalHead);
    // Let the fixture model finish while the conversation is still using its original prefix.
    await delay(220);
    await deferStagedCompaction(rt);
    assert.equal(rt.state.stagedCompaction?.state, "ready");
    assert.equal(rt.headEntryId, originalHead);
    assert.equal(rt.state.compactionEpoch, 0);
    assert.equal(JSON.stringify(projectCodingMessages(await rt.readEntries())), originalProjection);
    await rt.commit({ events: [{ event_type: "fixture.candidate_staged", payload: {} }] });
    const followup = await rt.kernel.receive({ timeoutMs: 5_000 });
    assert.ok(followup);
    await rt.commit({ ackedSeqs: [followup.seq], appendEntries: [
      { kind: "conversation.user_msg", data: { kind: "conversation.user_msg",
        content: [{ type: "text", text: "VERBATIM FOLLOW-UP" }] } },
    ] });
    assert.equal(await tryInstallStagedCompaction(rt, { ...view, entries: await rt.readEntries() },
      { cutIndex: 12, policy }), true);
    await rt.commit({ terminal: true });
  },
});
