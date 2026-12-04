import type { OpenSessionHandle, SessionHubPort, SessionSummary } from "@duya/plugin/session";
import { createInitialProjection, type SessionProjection } from "../presentation/projection.js";

export function fixtureSessionHub(
  open: (actorId: string) => Pick<OpenSessionHandle<SessionProjection>, "actorId" | "store"> &
    Partial<OpenSessionHandle<SessionProjection>>,
  summaries: readonly SessionSummary[] = [],
): SessionHubPort<SessionProjection> {
  let handle: OpenSessionHandle<SessionProjection> | null = null;
  let snapshot: ReturnType<SessionHubPort<SessionProjection>["getSnapshot"]> = {
    activeActorId: null, activeProjection: null, summaries,
  };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    getActive: () => handle,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async openOrFocus(actorId) {
      handle = open(actorId) as OpenSessionHandle<SessionProjection>;
      snapshot = { ...snapshot, activeActorId: actorId, activeProjection: handle.store.getSnapshot() };
      for (const listener of listeners) listener();
      return handle;
    },
    getHandle: actorId => handle?.actorId === actorId ? handle : null,
    listOpenActorIds: () => handle ? [handle.actorId] : [],
    pin() {},
    unpin() {},
    async refreshSummaries() { return [...summaries]; },
    async createAndFocus() { throw new Error("Unexpected session creation"); },
    async dispose() { listeners.clear(); },
  };
}

export function fixtureSessionStore(...args: Parameters<typeof createInitialProjection>) {
  const snapshot = createInitialProjection(...args);
  return { getSnapshot: () => snapshot, subscribe: () => () => {} };
}
