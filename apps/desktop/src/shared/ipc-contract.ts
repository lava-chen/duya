import type { RemoteMcpPort } from "@duya/client/host";
import type { MarketplacePort } from "@duya/plugin";
import type { HostMenuAction } from "@duya/ui";

export type KernelEndpoint = { wsUrl: string; token: string; mode: "embedded" | "external" };
export type DesktopMenuAction = HostMenuAction;
export type Theme = "system" | "light" | "dark";

export interface DuyaHostApi {
  kernel: {
    getEndpoint(): Promise<KernelEndpoint>;
    restart(): Promise<KernelEndpoint>;
  };
  marketplace: MarketplacePort;
  remoteMcp: RemoteMcpPort;
  marketplaceSkillMounts(): Promise<Array<{ virtual_path: string; host_path: string; mode: "read_only" }>>;
  dialog: { pickDirectory(): Promise<string | null> };
  shell: { openExternal(url: string): Promise<void> };
  app: {
    getMeta(): Promise<{ version: string; platform: string; isDev: boolean; localCodingDev: boolean; localMarketplace: boolean }>;
    setThemeSource(source: Theme): Promise<void>;
    runMenuAction(action: DesktopMenuAction): Promise<void>;
  };
}
export const ipc = {
  remoteMcpList: "remote-mcp:list", remoteMcpConnect: "remote-mcp:connect",
  remoteMcpSetGitHubMode: "remote-mcp:github-mode",
  remoteMcpReconnect: "remote-mcp:reconnect", remoteMcpDisconnect: "remote-mcp:disconnect",
  endpoint: "kernel:getEndpoint", restart: "kernel:restart",
  marketplaceSkillMounts: "marketplace:skillMounts",
  marketplaceList: "marketplace:list", marketplaceInstall: "marketplace:install",
  pickDirectory: "dialog:pickDirectory", openExternal: "shell:openExternal",
  meta: "app:getMeta", theme: "app:setThemeSource", menuAction: "app:menuAction",
} as const;
