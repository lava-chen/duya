import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";
const actor = await connectHarness();
const boot = await actor.bootstrap();
await actor.park({ expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [] });
