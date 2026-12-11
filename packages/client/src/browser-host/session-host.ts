import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { SessionHostPort, SessionPort, SessionPresentation, SessionProjection } from "@duya/plugin/session";
import { DuyaSessionClient, UiSessionHub, createLocalWorkspaceBinding, parseSandboxConfig, sessionPort } from "../core/index.js";

export function createSessionHost(kernel: KernelClient, skillMounts?: () => Promise<readonly {
  virtual_path: string; host_path: string; mode: "read_only";
}[]>, acceptsLocalSkills?: (input: Parameters<SessionPort["createSession"]>[0]) => boolean,
  protectedSession?: (input: Parameters<SessionPort["createSession"]>[0]) =>
    Promise<Awaited<ReturnType<SessionPort["createSession"]>> | null>): SessionHostPort {
  const sessions = new DuyaSessionClient(kernel);
  const port = <S extends SessionProjection>(presentation: SessionPresentation<S>): SessionPort<S> => {
    const original = sessionPort(sessions.withPresentation(presentation));
    if (!skillMounts && !protectedSession) return original;
    return { ...original, createSession: async input => {
      if (input.environment && input.environment.environment.kind !== "local") return original.createSession(input);
      const secured = await protectedSession?.(input);
      if (secured) return secured;
      if (!skillMounts) return original.createSession(input);
      const supplied = input.mounts ?? [];
      const overlaps = (left: string, right: string) => {
        const a = left.replace(/\/+$/u, ""), b = right.replace(/\/+$/u, "");
        return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
      };
      const extra = (await skillMounts()).filter(mount =>
        (acceptsLocalSkills?.(input) || mount.virtual_path.startsWith("/agent/marketplace/")) &&
        !supplied.some(current => overlaps(current.virtual_path, mount.virtual_path)));
      return extra.length ? original.createSession({ ...input, mounts: [...supplied, ...extra] })
        : original.createSession(input);
    } };
  };
  return {
    withPresentation: port,
    createHub: (presentation, options) => new UiSessionHub({
      ...options,
      client: port(presentation),
      keepAlive: presentation.keepAlive,
    }),
    workspaceBinding: createLocalWorkspaceBinding,
    parseSandboxConfig,
    async hasCapability(name) {
      return (await kernel.health()).capabilities?.includes(name) ?? false;
    },
  };
}
