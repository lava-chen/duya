import { connectWsClient, type KernelClient } from "@duya/client-sdk/ws";
import type { DuyaHostApi, KernelEndpoint, Theme } from "../shared/ipc-contract";

declare global { interface Window { duyaHost?: DuyaHostApi } }
export type PluginItem = { id: string; name: string; description?: string; enabled: boolean; view?: boolean; builtin?: boolean };
export type SandboxView = { id: string; title: string; html: string };
export type Models = {
  profiles: { id: string; modelId: string; providerId: string; accountId?: string; baseUrl?: string; legacy?: boolean }[];
  accounts: { accountId: string; providerId: string; label: string }[];
};
export type ModelInput = { id: string; modelId: string; providerId: string; accountId: string; baseUrl?: string };
export type Connected = { kernel: KernelClient; mode: KernelEndpoint["mode"]; address: string };

function osHost(): DuyaHostApi {
  if (!window.duyaHost) throw new Error("Duya Desktop must run in Electron.");
  return window.duyaHost;
}

export const host = {
  async connect(restart = false, external?: { address: string; token: string }): Promise<Connected> {
    let endpoint: KernelEndpoint;
    if (external) {
      const url = new URL(external.address);
      const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
      if ((url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) ||
          url.username || url.password || url.search || url.hash || !/^[a-f0-9]{64}$/i.test(external.token)) {
        throw new Error("Use a local WS or remote WSS address and the Kernel's 64-hex token.");
      }
      endpoint = { wsUrl: url.href, token: external.token, mode: "external" };
    } else {
      endpoint = await (restart ? osHost().kernel.restart() : osHost().kernel.getEndpoint());
    }
    const kernel = await connectWsClient(endpoint.wsUrl, { token: endpoint.token });
    return { kernel, mode: endpoint.mode, address: endpoint.wsUrl };
  },
  chooseDirectory: () => osHost().dialog.pickDirectory(),
  openExternal: (url: string) => osHost().shell.openExternal(url),
  setTheme: (theme: Theme) => window.duyaHost?.app.setThemeSource(theme),
};

export function configuration(kernel: KernelClient) {
  return {
    plugins: () => kernel.call("config.plugins.list", {}) as Promise<PluginItem[]>,
    toggle: (id: string, enabled: boolean) => kernel.call("config.plugins.toggle", { id, enabled }) as Promise<PluginItem[]>,
    open: (id: string) => kernel.call("config.plugins.open", { id }) as Promise<SandboxView>,
    models: () => kernel.call("config.models.list", {}) as Promise<Models>,
    saveModel: (input: ModelInput) => kernel.call("config.models.save", input) as Promise<Models>,
  };
}
