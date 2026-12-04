import React, { type ReactNode } from "react";
import { Button } from "../primitives/button";

export type ShellMode = "default" | "compact" | "immersive";
export type ShellTheme = "light" | "dark";

export function resolveShellMode(mode?: ShellMode, safe = false): ShellMode {
  return !safe && (mode === "compact" || mode === "immersive") ? mode : "default";
}

export function ShellFrame({ theme, activePlugin, mode = "default", settings = false, rail, escape, titleBar, sidebarCollapsed, children }: {
  theme: ShellTheme; activePlugin?: string | null; mode?: ShellMode; settings?: boolean; rail: ReactNode;
  escape?: { label: string; onClick(): void }; titleBar?: ReactNode; sidebarCollapsed?: boolean; children: ReactNode;
}) {
  const effectiveMode = resolveShellMode(mode === "immersive" && !escape ? "default" : mode);
  return <div data-duya-shell="" data-theme={theme} data-active-plugin={settings ? undefined : activePlugin ?? undefined}
    data-shell-mode={settings ? "default" : effectiveMode} data-settings={settings}
    data-duya-workbench-layout={titleBar ? "" : undefined} data-sidebar-collapsed={titleBar ? Boolean(sidebarCollapsed) : undefined}>
    {titleBar}
    {rail}
    <main className="duya-shell-main">{children}</main>
    {!settings && effectiveMode === "immersive" && escape &&
      <Button className="duya-shell-exit" onClick={escape.onClick}>{escape.label}</Button>}
  </div>;
}

export function ActivityRail({ label, tools, toolsLabel, footer, children }: {
  label: string; tools?: ReactNode; toolsLabel?: string; footer?: ReactNode; children?: ReactNode;
}) {
  return <aside data-duya-slot="rail" aria-label={label}>
    {children || <>
      <nav className="duya-rail-top" aria-label={toolsLabel}>{tools}</nav>
      <div className="duya-rail-bottom">{footer}</div>
    </>}
  </aside>;
}

export function RailButton({ label, current, disabled, onClick, children }: {
  label: string; current?: boolean; disabled?: boolean; onClick(): void; children: ReactNode;
}) {
  return <Button className="duya-rail-button" title={label} aria-label={label} aria-current={current ? "page" : undefined}
    disabled={disabled} onClick={onClick}>{children}</Button>;
}

export function PluginHubList({ title, children, empty }: { title: string; children: ReactNode; empty?: ReactNode }) {
  return <section data-duya-slot="hub">
    <h1>{title}</h1>
    <div className="duya-hub-list">{children}</div>
    {empty}
  </section>;
}
export function PluginHubItem({ title, description, status, trailingIcon, open, label, disabled }: {
  title: string; description?: string | null; status: string; trailingIcon?: ReactNode;
  open?: () => void; label?: string; disabled?: boolean;
}) {
  const copy = <>
    <span className="duya-hub-copy"><strong>{title}</strong>{description && <small>{description}</small>}</span>
    <span className="duya-hub-state">{status}{trailingIcon}</span>
  </>;
  return <article>{open ? <Button className="duya-hub-entry" aria-label={label} onClick={open} disabled={disabled}>{copy}</Button>
    : <div className="duya-hub-entry">{copy}</div>}</article>;
}
export function PluginViewport({ id, hidden, children }: { id: string; hidden?: boolean; children: ReactNode }) {
  return <div data-duya-slot="viewport" data-duya-plugin={id} hidden={hidden}>{children}</div>;
}
export function ShellBanner({ role, children }: { role: "alert" | "status"; children: ReactNode }) {
  return <div className="duya-shell-banner" role={role}>{children}</div>;
}

export { shellThemeOverrideCss, type ShellThemeTokens } from "./theme-overrides";

export { HarnessSwitcher, WorkbenchTitleBar, type HarnessOption } from "./workbench-navigation";
