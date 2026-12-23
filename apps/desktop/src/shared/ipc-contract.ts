import type { CreateSessionInput, SessionPort } from "@duya/plugin/session";
import type { RemoteMcpPort } from "@duya/client/host";
import type { MarketplacePort, MarketplaceSkillsPort } from "@duya/plugin";
import type { HostCatalogModel, HostMenuAction } from "@duya/ui";

export type KernelEndpoint = {
  wsUrl: string; token: string; mode: "embedded" | "external"; localConnectorHost?: true;
  /** Main emits this only after its authenticated owned Kernel accepted a packaged Harness. */
  packagedLocalHarnessReady?: true;
};
export type DesktopMenuAction = HostMenuAction;
export type Theme = "system" | "light" | "dark";

export interface DuyaHostApi {
  kernel: {
    getEndpoint(): Promise<KernelEndpoint>;
    restart(): Promise<KernelEndpoint>;
  };
  pluginService(id: string, operation: string, payload?: unknown): Promise<unknown>;
  protectedSession(input: CreateSessionInput): Promise<Awaited<ReturnType<SessionPort["createSession"]>> | null>;
  marketplace: MarketplacePort & MarketplaceSkillsPort;
  remoteMcp: RemoteMcpPort;
  modelCatalog: {
    list(force?: boolean): Promise<{ catalog: HostCatalogModel[]; disabledModels: string[] }>;
    setEnabled(key: string, enabled: boolean): Promise<void>;
    activate(id: string): Promise<void>;
  };
  marketplaceSkillMounts(): Promise<Array<{ virtual_path: string; host_path: string; mode: "read_only" }>>;
  skills: {
    list(): Promise<{ personal: Array<{ id: string; name: string; description: string }>; disabled: string[]; managedPlugins: string[] }>;
    read(id: string): Promise<string>;
    open(id: string, reveal?: boolean): Promise<void>;
    uninstallPersonal(id: string): Promise<void>;
    setEnabled(id: string, enabled: boolean): Promise<void>;
  };
  dialog: { pickDirectory(): Promise<string | null> };
  shell: { openExternal(url: string): Promise<void> };
  app: {
    getMeta(): Promise<{ version: string; platform: string; isDev: boolean; localHarnessDev: boolean; localMarketplace: boolean }>;
    setThemeSource(source: Theme): Promise<void>;
    runMenuAction(action: DesktopMenuAction): Promise<void>;
  };
}
export const ipc = {
  remoteMcpList: "remote-mcp:list", remoteMcpConnect: "remote-mcp:connect",
  remoteMcpSetWriteMode: "remote-mcp:write-mode",
  remoteMcpReconnect: "remote-mcp:reconnect", remoteMcpDisconnect: "remote-mcp:disconnect",
  pluginService: "plugins:service", protectedSession: "sessions:protectedCreate",
  endpoint: "kernel:getEndpoint", restart: "kernel:restart",
  modelCatalog: "models:catalog", modelEnabled: "models:enabled", modelActivate: "models:activate",
  marketplaceSkillMounts: "marketplace:skillMounts",
  skillsUninstallPersonal: "skills:uninstallPersonal",
  skillsList: "skills:list", skillsRead: "skills:read", skillsOpen: "skills:open", skillsSetEnabled: "skills:setEnabled",
  marketplaceList: "marketplace:list", marketplaceListSkills: "marketplace:listSkills", marketplaceReadSkill: "marketplace:readSkill", marketplaceInstall: "marketplace:install",
  pickDirectory: "dialog:pickDirectory", openExternal: "shell:openExternal",
  meta: "app:getMeta", theme: "app:setThemeSource", menuAction: "app:menuAction",
} as const;
