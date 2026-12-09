import { connectHarness } from "../../../sdk/typescript/packages/harness-sdk/index.mjs";

const kernel = await connectHarness();
const boot = await kernel.bootstrap();
const message = await kernel.receive();
const stage = boot.checkpoint?.control_state?.stage ?? message?.payload?.kind;
const fsGrant = { resource_pattern: "/fs", actions: ["write"], policy: "ask", constraints: {}, expires_at_ms: null };
const spawnGrant = { resource_pattern: "/actors", actions: ["spawn"], policy: "allow", constraints: {}, expires_at_ms: null };
const mount = { virtual_path: "/workspace", from_parent_path: "/workspace", mode: "read_write" };
const spawn = (kind, grants) => kernel.actors.spawn({
  harness_template: "grant-revocation", mounts: [mount], grants, initial_message: { kind }, idempotency_key: kind,
});
const checkpoint = {
  expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0,
  ackedSeqs: message ? [message.seq] : [],
};
const invoke = (onTrap) => kernel.invoke("/fs", "write", {
  path: `/workspace/${kernel.actorId}.txt`, data: "must not be written",
}, { idempotencyKey: "write", onTrap });

if (stage === "root") {
  await spawn("child", [fsGrant, spawnGrant]);
  await kernel.park(checkpoint);
} else if (stage === "child") {
  await spawn("waiting", [fsGrant]);
  await spawn("parked", [fsGrant]);
  await kernel.park(checkpoint);
} else if (["waiting", "parked", "resume"].includes(stage)) {
  let result;
  try {
    result = await invoke(stage === "parked" ? "return_pending" : "wait");
  } catch (error) {
    result = { code: error.code };
  }
  if (result.trap_id) {
    await kernel.park({
      ...checkpoint,
      controlState: { stage: "resume" },
      waitTraps: { trap_ids: [result.trap_id], mode: "all" },
    });
  } else {
    await kernel.commit({
      ...checkpoint,
      appendEntries: [{ entry_id: `revocation-${kernel.actorId}`, parent_id: null, kind: "revocation.result", data: result }],
      headEntryId: `revocation-${kernel.actorId}`,
      terminal: true,
    });
  }
}
await kernel.close();
