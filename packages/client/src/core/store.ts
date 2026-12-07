import { rawPresentation } from "./projection.js";
import type { ProjectionAction, SessionPresentation, SessionProjection } from "@duya/plugin/session";
import type { ActorStatus } from "@duya-ai/protocol";

export type StoreListener = () => void;

/**
 * Framework-agnostic subscription store compatible with React `useSyncExternalStore`
 * as well as headless CLI and terminal TUI consumers.
 */
export class SessionStore<S extends SessionProjection = SessionProjection> {
  private snapshot: S;
  private listeners = new Set<StoreListener>();

  constructor(
    actorId: string,
    protocol: string | null,
    status: ActorStatus = "CREATED",
    traits: string[] = [],
    private readonly presentation = rawPresentation as SessionPresentation<S>,
  ) {
    this.snapshot = presentation.initialize(actorId, protocol, status, traits);
  }

  getSnapshot = (): S => this.snapshot;

  subscribe = (listener: StoreListener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispatch(action: ProjectionAction): S {
    const next = this.presentation.reduce(this.snapshot, action);
    if (next !== this.snapshot) {
      this.snapshot = next;
      for (const listener of this.listeners) {
        listener();
      }
    }
    return this.snapshot;
  }
}
