import type { ComponentType } from "react";
import type { ShellThemeTokens } from "../shell/theme-overrides";

export interface AgentUiHost<TClient> {
  readonly client: TClient;
  readonly locale: string;
  readonly theme: "light" | "dark";
  readonly chooseDirectory: () => Promise<string | null>;
  readonly notify: (text: string) => void;
}

export interface AgentUiPlugin<TClient> {
  readonly id: string;
  readonly name: string;
  readonly shellMode?: "default" | "compact" | "immersive";
  readonly themeTokens?: ShellThemeTokens;
  readonly View: ComponentType<{ host: AgentUiHost<TClient> }>;
  readonly SettingsView?: ComponentType<{ host: AgentUiHost<TClient> }>;
}
