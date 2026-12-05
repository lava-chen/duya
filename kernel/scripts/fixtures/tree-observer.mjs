import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
const boot = await kernel.bootstrap();
const msg = await kernel.receive();
if (msg?.payload?.kind === "root") {
  await kernel.invoke("/process", "run", { program: "/bin/true", args: [], cwd: "/workspace", env: {}, timeout_ms: 1000 }, {
    idempotencyKey: "root-process",
  });
  for (const key of ["one", "two"]) {
    await kernel.actors.spawn({
      harness_template: "tree-observer", mounts: [],
      grants: [{ resource_pattern: "/process", actions: ["run"], policy: "ask", constraints: {}, expires_at_ms: null }],
      initial_message: { kind: "child" }, idempotency_key: key,
    });
  }
  await kernel.park({ expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [msg.seq], reason: "test" });
} else if (msg?.payload?.kind === "child") {
  const result = await kernel.invoke("/process", "run", { program: "/bin/true", args: [], cwd: "/", env: {} }, {
    idempotencyKey: "child-process", onTrap: "return_pending",
  });
  if (result.trap_id) {
    await kernel.park({ expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [msg.seq], waitTraps: { trap_ids: [result.trap_id], mode: "all" } });
  }
}
await kernel.close();
