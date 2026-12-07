import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { SessionHostPort } from "@duya/plugin/session";
import { DuyaSessionClient, UiSessionHub, createLocalWorkspaceBinding, parseSandboxConfig, sessionPort } from "../core/index.js";

export function createSessionHost(kernel: KernelClient): SessionHostPort {
  const sessions = new DuyaSessionClient(kernel);
  return {
    withPresentation: presentation => sessionPort(sessions.withPresentation(presentation)),
    createHub: (presentation, options) => new UiSessionHub({
      ...options,
      client: sessionPort(sessions.withPresentation(presentation)),
      keepAlive: presentation.keepAlive,
    }),
    workspaceBinding: createLocalWorkspaceBinding,
    parseSandboxConfig,
    async hasCapability(name) {
      return (await kernel.health()).capabilities?.includes(name) ?? false;
    },
  };
}
