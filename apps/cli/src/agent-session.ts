import { SessionStore as ClientSessionStore } from "@duya/client";
import type { SessionPort, OpenSessionHandle as PortHandle } from "@duya/plugin/session";
import type { LocalHostHandle } from "@duya/client/host";
import { codingPresentation, type SessionProjection } from "@duya/agent-coding/presentation";
import type { ActorStatus } from "@duya-ai/protocol";

export type DuyaSessionClient = SessionPort<SessionProjection>;
export type OpenSessionHandle = PortHandle<SessionProjection>;
export type PresentedHost = Omit<LocalHostHandle, "sessions"> & { sessions: DuyaSessionClient };

export class SessionStore extends ClientSessionStore<SessionProjection> {
  constructor(actorId: string, protocol: string | null, status?: ActorStatus, traits?: string[]) {
    super(actorId, protocol, status, traits, codingPresentation);
  }
}
