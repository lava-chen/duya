import type { ComponentType } from "react";
import type { SessionHostPort } from "@duya/plugin/session";
import type { ShellThemeTokens } from "./shell/theme-overrides";

export type Theme = "system" | "light" | "dark";
export type UiThemeMode = "light" | "dark";

export interface HostBridge {
  readonly chooseDirectory?: () => Promise<string | null>;
  readonly openExternal: (url: string) => Promise<void>;
  readonly setTheme?: (theme: Theme) => Promise<void> | undefined;
}

export interface HostContext {
  readonly sessions: SessionHostPort;
  readonly bridge: HostBridge;
  readonly locale: string;
  readonly theme: UiThemeMode;
  readonly canCreateLocalSessions: boolean;
  readonly notify: (text: string) => void;
}

export interface AgentUiPlugin {
  readonly id: string;
  readonly name: string;
  readonly shellMode?: "default" | "compact" | "immersive";
  readonly themeTokens?: ShellThemeTokens;
  readonly View: ComponentType<{ host: HostContext }>;
  readonly SettingsView?: ComponentType<{ host: HostContext }>;
}
