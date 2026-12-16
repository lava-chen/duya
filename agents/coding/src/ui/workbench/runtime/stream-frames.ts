import type { SessionHubPort } from "@duya/plugin/session";
import type { SessionProjection } from "../../../presentation/projection";

type Hub = Pick<SessionHubPort<SessionProjection>, "getSnapshot" | "subscribe">;
type Snapshot = ReturnType<Hub["getSnapshot"]>;

function continuesStream(previous: Snapshot, current: Snapshot): boolean {
  const before = previous.activeProjection;
  const after = current.activeProjection;
  if (!before || !after || previous.summaries !== current.summaries ||
    before.actorId !== after.actorId || before.ephemeralByCallId === after.ephemeralByCallId ||
    before.entries !== after.entries || before.turnStatus !== after.turnStatus ||
    before.pendingTraps !== after.pendingTraps || before.pendingInteraction !== after.pendingInteraction) return false;

  const old = before.ephemeralByCallId;
  const calls = Object.values(after.ephemeralByCallId);
  if (calls.length !== Object.keys(old).length) return false;
  return calls.every(call => {
    const prev = old[call.callId];
    return prev === call || (prev && prev.kind === call.kind &&
      Boolean(prev.thinking) === Boolean(call.thinking) && Boolean(prev.text) === Boolean(call.text) &&
      prev.displayOrder?.length === call.displayOrder?.length &&
      Object.keys(prev.toolCalls).length === Object.keys(call.toolCalls).length);
  });
}

// Keep every delta in the store. Only defer redundant React notifications.
export function subscribeStreamFrames(hub: Hub, notify: () => void) {
  if (typeof requestAnimationFrame !== "function") return hub.subscribe(notify);
  let previous = hub.getSnapshot();
  let frame: number | undefined;
  const cancel = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  };
  const unsubscribe = hub.subscribe(() => {
    const current = hub.getSnapshot();
    const defer = continuesStream(previous, current);
    previous = current;
    if (!defer) {
      cancel();
      notify();
    } else {
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        notify();
      });
    }
  });
  return () => { cancel(); unsubscribe(); };
}
