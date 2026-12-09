import { SessionStore as ClientSessionStore } from "@duya/client";
import type { SessionPort, OpenSessionHandle as PortHandle, SessionPresentation } from "@duya/plugin/session";
import type { LocalHostHandle } from "@duya/client/host";
import type { ActorStatus } from "@duya-ai/protocol";

export type DuyaSessionClient = SessionPort<import("@duya/plugin/session").SessionProjection>;
export type OpenSessionHandle = PortHandle<import("@duya/plugin/session").SessionProjection>;
export type PresentedHost = Omit<LocalHostHandle, "sessions"> & { sessions: DuyaSessionClient };

/**
 * Session store whose projection is supplied per protocol by the agent's own
 * trusted client module. Protocols with no agent client module use the host's
 * raw projection instead of another agent's.
 */
export class SessionStore extends ClientSessionStore<import("@duya/plugin/session").SessionProjection> {
  constructor(
    actorId: string,
    protocol: string | null,
    status?: ActorStatus,
    traits?: string[],
    presentation?: SessionPresentation<import("@duya/plugin/session").SessionProjection>,
  ) {
    super(actorId, protocol, status, traits, presentation);
  }
}
