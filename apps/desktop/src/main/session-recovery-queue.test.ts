import { expect, it } from "vitest";
import type { ActorRecord, JournalEvent } from "@duya-ai/protocol";
import { canRestoreOnSend } from "./session-recovery-queue";

const actor = (status: ActorRecord["status"], last_journal_seq: number, last_channel_seq = 0) =>
  ({ status, last_journal_seq, last_channel_seq, lease_epoch: 2 }) as ActorRecord;
const event = (seq: number, event_type: string, payload: JournalEvent["payload"] = {}) =>
  ({ seq, event_type, epoch: 2, payload }) as JournalEvent;
const park = event(20, "ACTOR_PARKED", { reason: "idle" });

it("restores a fresh actor or a complete idle park checkpoint", () => {
  expect(canRestoreOnSend(actor("CREATED", 1), [], "new")).toBe(true);
  expect(canRestoreOnSend(actor("PARKED", 20, 7), [park], "new")).toBe(true);
});
it("rejects a backlog, missing evidence and non-idle parks; accepts the same retry key", () => {
  const parked = actor("PARKED", 21, 8);
  expect(canRestoreOnSend(parked, [], "new")).toBe(false);
  expect(canRestoreOnSend(parked, [park], "new")).toBe(false);
  expect(canRestoreOnSend(parked, [park, event(21, "MSG_ADMITTED", { idempotency_key: "old" })], "new")).toBe(false);
  expect(canRestoreOnSend(parked, [park, event(21, "MSG_ADMITTED", { idempotency_key: "new" })], "new")).toBe(true);
  expect(canRestoreOnSend(parked, [event(21, "ACTOR_PARKED", { reason: "approval" })], "new")).toBe(false);
});
