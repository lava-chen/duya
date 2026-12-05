import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
try {
  const boot = await kernel.bootstrap();
  const message = await kernel.receive();
  const { script, outside, action } = message.payload;
  if (action === "approve") {
    const pending = await kernel.invoke("/net", "http", {
      method: "GET", url: "https://registry.npmjs.org/is-number/latest",
    }, { idempotencyKey: "forced-approval", onTrap: "return_pending" });
    await kernel.commit({
      expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [message.seq],
      events: [{ event_type: "test.managed.approval", payload: pending }],
    });
    await kernel.park({ expectedCheckpointSeq: 1, reason: "awaiting_trap" });
  } else {
    let hostReadDenied = false;
    try { await kernel.invoke("/fs", "read", { path: outside, encoding: "utf8" }); }
    catch (error) { hostReadDenied = error.code === "CAPABILITY_DENIED" || error.code === "MOUNT_VIOLATION"; }
    let result;
    try {
      result = await kernel.invoke("/process", "run", {
        program: "/bin/sh", args: ["-eu", "-c", script], cwd: "/workspace",
        env: { AMBIENT_PLAIN: "injected", OPENAI_API_KEY: "request-credential" }, timeout_ms: 25_000,
      }, { idempotencyKey: "managed-process" });
    } catch (error) {
      if (action !== "expect-denied") throw error;
      result = { output: { error: String(error.message), code: error.code } };
    }
    await kernel.commit({
      expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [message.seq],
      events: [{ event_type: "test.managed.result", payload: { ...result.output, hostReadDenied } }],
      terminal: true,
    });
  }
} finally {
  await kernel.close();
}
