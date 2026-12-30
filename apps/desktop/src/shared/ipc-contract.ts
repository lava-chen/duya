import type { ActorRecord, JournalEvent, WireFrame } from "@duya-ai/protocol";
import type { ModelCatalogPort } from "@duya-ai/client-sdk/models";
import type { CreateSessionInput, SessionPort } from "@duya/plugin/session";
import type { InstalledAppPort, RemoteMcpPort } from "@duya/client/host";
import type { MarketplacePort, MarketplaceSkillsPort } from "@duya/plugin";
import type { HostCatalogModel, HostMenuAction } from "@duya/ui";

export type KernelEndpoint = {
  wsUrl: string; token: string; mode: "embedded" | "external"; localConnectorHost?: true;
  /** Main emits this only after its authenticated owned Kernel accepted a packaged Harness. */
  packagedLocalHarnessReady?: true;
};
/** No pipe names, local WS addresses, or credentials cross this boundary.
 * Main cannot emit this as a product endpoint until native admission passes. */
export type NativeOwnerEndpoint = {
  transport: "owner-ipc";
  mode: "embedded";
  ownerSession: string;
};
export type DesktopKernelEndpoint = KernelEndpoint | NativeOwnerEndpoint;

export type DesktopMenuAction = HostMenuAction;
export type Theme = "system" | "light" | "dark";

export interface LocalHarnessInspection {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly harnessName: string;
  readonly protocolId: string;
  readonly trustTier: string;
  readonly entrypoint: { readonly program: string; readonly args: readonly string[] };
  readonly requires?: {
    readonly models?: readonly string[];
    readonly resources?: ReadonlyArray<{ readonly resource: string; readonly actions: readonly string[]; readonly reason?: string }>;
  };
  readonly workerCount: number;
  readonly integrity: string;
  readonly approval: string;
  readonly sourceDir: string;
}

export interface LocalHarnessMutationResult {
  readonly id: string;
  readonly message: string;
  readonly registered: readonly string[];
  readonly unregistered: readonly string[];
  readonly version?: string;
  readonly harnessName?: string;
  readonly integrity?: string;
  readonly enabled?: boolean;
}

export interface LocalHarnessPort {
  inspect(sourceDir: string): Promise<LocalHarnessInspection>;
  install(sourceDir: string): Promise<LocalHarnessMutationResult>;
  uninstall(id: string): Promise<LocalHarnessMutationResult>;
  setEnabled(id: string, enabled: boolean): Promise<LocalHarnessMutationResult>;
  sync(): Promise<{ registered: string[]; unregistered: string[]; defaultHarnessName: string | null }>;
}

/** Deliberately narrower Windows-native Harness workbench; no raw
 * native pipe/transport, workspace, arbitrary grant or program is exposed. */
export interface WindowsScopedArtifact {
  id:string;name:string;version:string;harnessName:string;protocol:string;integrity:string;requestsDefaultModel:boolean;
}
export interface WindowsScopedModel {resource:string;model:string;protocol:string}
export interface WindowsScopedSnapshot {
  harnesses:Array<{preview:WindowsScopedArtifact;enabled:boolean}>;
  models:WindowsScopedModel[];
  actors:ActorRecord[];
}
export interface WindowsScopedHarnessPort {
  snapshot():Promise<WindowsScopedSnapshot>;
  install():Promise<WindowsScopedArtifact|null>;
  disable(id:string):Promise<boolean>;
  configureModel(input:{protocol:"openai"|"anthropic";baseUrl:string;model:string;apiKey:string}):Promise<boolean>;
  create(id:string,modelResource:string|null):Promise<{actor_id:string;status:string;cp_seq:number}|null>;
  resume(actorId:string):Promise<boolean>;
  send(actorId:string,text:string):Promise<void>;
  watch(actorId:string):Promise<void>;
  onJournal(callback:(actorId:string,event:JournalEvent)=>void):()=>void;
}

export interface DuyaHostApi {
  windowsScopedHarness?:WindowsScopedHarnessPort;
  kernel: {
    getEndpoint(): Promise<DesktopKernelEndpoint>;
    restart(): Promise<DesktopKernelEndpoint>;
    ownerExchange?(session: string, frame: WireFrame): Promise<WireFrame>;
    ownerClose?(session: string): Promise<void>;
    ownerPush?(session:string,onFrame:(frame:WireFrame)=>void):()=>void;
  };
  pluginService(id: string, operation: string, payload?: unknown): Promise<unknown>;
  protectedSession(input: CreateSessionInput): Promise<Awaited<ReturnType<SessionPort["createSession"]>> | null>;
  installedApps: InstalledAppPort;
  marketplace: MarketplacePort & MarketplaceSkillsPort;
  localHarnesses: LocalHarnessPort & {
    list(): Promise<Array<{ id: string; name: string; version: string; harnessName: string; active: boolean }>>;
    install(): Promise<{ id: string; message: string; runtimeWarning?: string } | null>;
    mutate(action: "enable" | "disable", id: string): Promise<{ id: string; message: string; runtimeWarning?: string } | null>;
  };
  remoteMcp: RemoteMcpPort;
  modelCatalog: ModelCatalogPort & {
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
    getMeta(): Promise<{ version: string; platform: string; isDev: boolean; installedAppControl?: true; windowsScopedHarnessSupport?:true; localHarnessDev: boolean; localHarnessSupport: boolean; localMarketplace: boolean }>;
    setThemeSource(source: Theme): Promise<void>;
    runMenuAction(action: DesktopMenuAction): Promise<void>;
  };
}
export const ipc = {
  remoteMcpList: "remote-mcp:list", remoteMcpConnect: "remote-mcp:connect",
  remoteMcpSetWriteMode: "remote-mcp:write-mode",
  remoteMcpReconnect: "remote-mcp:reconnect", remoteMcpDisconnect: "remote-mcp:disconnect",
  pluginService: "plugins:service", protectedSession: "sessions:protectedCreate",
  installedAppOpen: "installed-app:open", installedAppOp: "installed-app:op",
  harnessList: "harnesses:list", harnessInstall: "harnesses:installWithDialog", harnessMutate: "harnesses:mutate",
  endpoint: "kernel:getEndpoint", restart: "kernel:restart",
  ownerExchange: "kernel:ownerExchange", ownerClose: "kernel:ownerClose", ownerPush:"kernel:ownerPush",
  windowsScopedCall:"windows-scoped:call", windowsScopedJournal:"windows-scoped:journal",
  modelCatalog: "models:catalog", modelCapabilities: "models:capabilities", modelEnabled: "models:enabled", modelActivate: "models:activate",
  marketplaceSkillMounts: "marketplace:skillMounts",
  harnessesInspect: "harnesses:inspect", harnessesInstall: "harnesses:install",
  harnessesUninstall: "harnesses:uninstall", harnessesSetEnabled: "harnesses:setEnabled", harnessesSync: "harnesses:sync",
  skillsUninstallPersonal: "skills:uninstallPersonal",
  skillsList: "skills:list", skillsRead: "skills:read", skillsOpen: "skills:open", skillsSetEnabled: "skills:setEnabled",
  marketplaceList: "marketplace:list", marketplaceListSkills: "marketplace:listSkills", marketplaceReadSkill: "marketplace:readSkill", marketplaceInstall: "marketplace:install",
  pickDirectory: "dialog:pickDirectory", openExternal: "shell:openExternal",
  meta: "app:getMeta", theme: "app:setThemeSource", menuAction: "app:menuAction",
} as const;
