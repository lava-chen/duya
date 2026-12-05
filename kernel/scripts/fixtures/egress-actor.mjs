import fs from "node:fs";
import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
try {
  const boot = await kernel.bootstrap();
  const message = await kernel.receive();
  const outcome = await kernel.invoke("/process", "run", {
    program: "/bin/sh", args: ["-eu", "-c", message.payload.script],
    cwd: "/workspace", env: { HTTPS_PROXY: "http://127.0.0.1:9", PLAIN_FLAG: "not-forwarded" },
    timeout_ms: 35_000,
  }, { idempotencyKey: "egress-probe" });
  await kernel.commit({
    expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [message.seq],
    events: [{ event_type: "test.egress.result", payload: outcome.output }], terminal: true,
  });
} catch (error) {
  fs.writeFileSync(process.argv[2], String(error.stack ?? error));
  throw error;
} finally {
  await kernel.close();
}
