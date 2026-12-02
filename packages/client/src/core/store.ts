import {
  createInitialProjection,
  reduceSessionProjection,
  type ProjectionAction,
  type SessionProjection,
} from "./projection.js";
import type { ActorStatus } from "@duya/protocol";

export type StoreListener = () => void;

/**
 * Framework-agnostic subscription store compatible with React `useSyncExternalStore`
 * as well as headless CLI and terminal TUI consumers.
 */
export class SessionStore {
  private snapshot: SessionProjection;
  private listeners = new Set<StoreListener>();

  constructor(
    actorId: string,
    protocol: string | null,
    status: ActorStatus = "CREATED",
    traits: string[] = [],
  ) {
    this.snapshot = createInitialProjection(actorId, protocol, status, traits);
  }

  getSnapshot = (): SessionProjection => this.snapshot;

  subscribe = (listener: StoreListener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispatch(action: ProjectionAction): SessionProjection {
    const next = reduceSessionProjection(this.snapshot, action);
    if (next !== this.snapshot) {
      this.snapshot = next;
      for (const listener of this.listeners) {
        listener();
      }
    }
    return this.snapshot;
  }
}
