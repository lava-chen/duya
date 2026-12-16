import type { ActorRecord, JournalEvent } from "@duya-ai/protocol";

/** Only a contiguous journal after a clean park can exclude previously admitted inputs. */
export function canRestoreOnSend(actor: ActorRecord, events: readonly JournalEvent[], key: string): boolean {
  if (actor.kill_requested || actor.pause_requested) return false;
  if (actor.status === "CREATED" && actor.last_channel_seq === 0) return true;
  if (actor.status !== "PARKED") return false;
  const park = [...events].reverse().find(event => event.event_type === "ACTOR_PARKED" && event.epoch === actor.lease_epoch);
  if (!park || (park.payload as { reason?: string } | null)?.reason !== "idle") return false;
  const after = events.filter(event => event.seq > park.seq);
  return (after.at(-1)?.seq ?? park.seq) === actor.last_journal_seq &&
    after.every((event, i) => event.seq === park.seq + i + 1 &&
      !["ACTOR_PAUSED", "ACTOR_RESUMED"].includes(event.event_type) &&
      (event.event_type !== "MSG_ADMITTED" ||
        (event.payload as { idempotency_key?: string } | null)?.idempotency_key === key));
}
