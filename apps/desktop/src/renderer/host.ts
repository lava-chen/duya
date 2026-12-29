import type { ConnectHost } from "@duya/client/host";
import type { HostBridge } from "@duya/ui";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import type { DuyaHostApi, KernelEndpoint } from "../shared/ipc-contract";

declare global { interface Window { duyaHost?: DuyaHostApi } }
function osHost(): DuyaHostApi {
  if (!window.duyaHost) throw new Error("Duya Desktop must run in Electron.");
  return window.duyaHost;
}

export function canCreateDesktopLocalSessions(
  endpoint: KernelEndpoint, meta: { isDev: boolean; localHarnessDev: boolean }, requestedExternal: boolean,
): boolean {
  if (requestedExternal || endpoint.mode !== "embedded" || endpoint.localConnectorHost !== true) return false;
  return meta.isDev ? meta.localHarnessDev === true : endpoint.packagedLocalHarnessReady === true;
}

export const connect: ConnectHost = async ({ restart, external }) => {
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
    try {
      const meta = await osHost().app.getMeta();
      return { kernel, mode: endpoint.mode, address: endpoint.wsUrl, canCreateLocalSessions: canCreateDesktopLocalSessions(endpoint, meta, Boolean(external)) && (meta.localHarnessSupport || meta.localHarnessDev), canManageLocalPlugins: meta.localMarketplace && !external,
        canManageLocalConnectors: meta.localMarketplace && !external && endpoint.localConnectorHost === true };
    } catch (error) {
      kernel.close();
      throw error;
    }
};

export const bridge: HostBridge = {
  menu: {
    get platform() { return document.documentElement.dataset.duyaWindowPlatform ?? ""; },
    run: action => osHost().app.runMenuAction(action),
  },
  chooseDirectory: () => osHost().dialog.pickDirectory(),
  openExternal: (url: string) => osHost().shell.openExternal(url),
  setTheme: theme => window.duyaHost?.app.setThemeSource(theme),
};
