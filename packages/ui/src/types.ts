import type { ComponentType, ReactNode } from "react";
import type { ContractBindingPlan, SessionHostPort } from "@duya/plugin/session";
import type { ShellThemeTokens } from "./shell/theme-overrides";

export type Theme = "system" | "light" | "dark";
export type UiThemeMode = "light" | "dark";

export type HostMenuAction =
  | "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll"
  | "zoomIn" | "zoomOut" | "resetZoom" | "closeWindow" | "live" | "about";

export interface HostBridge {
  readonly menu?: { readonly platform: string; run(action: HostMenuAction): Promise<void> };
  readonly chooseDirectory?: () => Promise<string | null>;
  readonly openExternal: (url: string) => Promise<void>;
  readonly setTheme?: (theme: Theme) => Promise<void> | undefined;
}

export interface HostModelProfile {
  readonly id: string;
  readonly modelId: string;
  readonly providerId: string;
  readonly accountId?: string;
  readonly baseUrl?: string;
  readonly legacy?: boolean;
  readonly selectionOnly?: boolean;
}

export interface HostCatalogModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  readonly supportsTools?: boolean;
  readonly accountId?: string;
  readonly baseUrl?: string;
  readonly enabled?: boolean;
  readonly source?: "account" | "provider" | "builtin";
  readonly supportsThinking?: boolean;
  /** The reported limit for this route; not a selectable Provider request option. */
  readonly contextWindow?: number;
  readonly reasoningEfforts?: readonly string[];
}

export interface HostModels {
  readonly profiles: readonly HostModelProfile[];
  readonly accounts: readonly { readonly accountId: string; readonly providerId: string; readonly label: string; readonly baseUrl?: string }[];
  readonly catalog?: readonly HostCatalogModel[];
  readonly disabledModels?: readonly string[];
}

export interface HostModelInput {
  readonly id: string;
  readonly modelId: string;
  readonly providerId: string;
  readonly accountId: string;
  readonly baseUrl?: string;
}

export interface HostLocalEnvironmentInput {
  id?: string;
  name: string;
  roots: readonly { path: string; mode: "read_only" | "read_write" }[];
  cwd: string;
  envVars: Record<string, string>;
}

export interface HostLocalEnvironmentPreset extends HostLocalEnvironmentInput { id: string }

export interface HostLocalEnvironmentPort {
  list(): Promise<readonly HostLocalEnvironmentPreset[]>;
  save(input: HostLocalEnvironmentInput): Promise<HostLocalEnvironmentPreset>;
}

/**
 * Host-owned configuration a plug-in view may read or write. Absent when the host
 * has no Kernel connection, so views must degrade instead of assuming it exists.
 */
export type HostAttachmentSnapshot = { id: string; mimeType: string; bytes: number };
export interface HostAttachmentPort {
  put(actorId: string, mimeType: string, base64: string): Promise<HostAttachmentSnapshot>;
  get(actorId: string, id: string): Promise<HostAttachmentSnapshot & { base64: string }>;
}

export interface HostMcpService {
  displayName?: string;
  unavailable?: boolean;
  sessionDisabled?: boolean;
  resources?: readonly string[];
  id:string;
  mounted:boolean;
  enabled?:boolean;
  toolNames:readonly string[];
}
export interface HostConfigPort {
  models(force?: boolean): Promise<HostModels>;
  peekModels?(): HostModels | undefined;
  saveModel(input: HostModelInput): Promise<HostModels>;
  activateModel?(input: HostModelInput): Promise<HostModels>;
  localEnvironments?: HostLocalEnvironmentPort;
  attachments?: HostAttachmentPort;
  listMcpServices?(): Promise<readonly HostMcpService[]>;
  registeredMcpTools?(): Promise<readonly { id: string; toolNames: readonly string[] }[]>;
}

export interface HostSidebarNavigation {
  readonly title: string;
  readonly sessionId?: string;
  readonly openSession?: (sessionId: string) => Promise<void> | void;
}

export interface HostSidebar {
  readonly mount: HTMLElement;
  readonly titleActionsMount?: HTMLElement;
  readonly initialSessionId?: string;
  reportNavigation(navigation?: HostSidebarNavigation): void;
}

/** Prepared by ProductHost for the current Harness; no session or Host API reaches the view. */
export interface HostWorkbenchView {
  readonly id: string;
  readonly point: string;
  readonly title: string;
  render(sessionId: string | null): ReactNode;
}

export interface HostPluginSettingsSnapshot {
  readonly revision: number;
  readonly value: Record<string, unknown>;
}
export interface HostPluginSettingsPort {
  load(): Promise<HostPluginSettingsSnapshot>;
  save(revision: number, value: Record<string, unknown>): Promise<HostPluginSettingsSnapshot>;
}

export interface HostContext {
  /** A user-initiated, unsent draft offered to the currently selected trusted Harness. */
  readonly newConversationDraft?: { id: string; text: string; acknowledge(): void };
  readonly workbenchViews?: readonly HostWorkbenchView[];
  /** Present only for trusted views mounted in a shared product sidebar. */
  readonly sidebar?: HostSidebar;
  readonly sessions: SessionHostPort;
  /** Public launch-time capability plan; Kernel still revalidates delegation. */
  readonly contractPlan?: ContractBindingPlan;
  readonly bridge: HostBridge;
  readonly locale: string;
  readonly theme: UiThemeMode;
  readonly canCreateLocalSessions: boolean;
  readonly notify: (text: string) => void;
  readonly openPluginCenter?: (section:"plugins"|"mcp"|"skills") => void;
  readonly config?: HostConfigPort;
  /** A trusted Host send may have restarted the local Kernel; refresh only if the endpoint changed. */
  readonly refreshLocalConnection?: (address: string) => void;
  /** The Host binds this port to the currently selected trusted plugin. */
  readonly pluginSettings?: HostPluginSettingsPort;
  readonly pluginService?: (operation: string, payload?: unknown) => Promise<unknown>;
}

export interface AgentUiPlugin {
  readonly id: string;
  readonly name: string;
  readonly workbench?: {
    readonly points: readonly string[];
    readonly themeTokens?: boolean;
  };
  readonly shellMode?: "default" | "compact" | "immersive";
  readonly themeTokens?: ShellThemeTokens;
  readonly View?: ComponentType<{ host: HostContext }>;
  readonly SettingsView?: ComponentType<{ host: HostContext }>;
}
