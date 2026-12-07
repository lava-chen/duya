import React, { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { PaneResizeHandle } from "../workspace/pane-resize-handle";
import { Button } from "../primitives/button";

export type ShellMode = "default" | "compact" | "immersive";
export type ShellTheme = "light" | "dark";

export function resolveShellMode(mode?: ShellMode, safe = false): ShellMode {
  return !safe && (mode === "compact" || mode === "immersive") ? mode : "default";
}

export function ShellFrame({ theme, activePlugin, mode = "default", settings = false, rail, escape, titleBar, sidebarCollapsed, sidebarResizeLabel, children }: {
  theme: ShellTheme; activePlugin?: string | null; mode?: ShellMode; settings?: boolean; rail: ReactNode;
  escape?: { label: string; onClick(): void }; titleBar?: ReactNode; sidebarCollapsed?: boolean; sidebarResizeLabel?: string; children: ReactNode;
}) {
  const shell = useRef<HTMLDivElement>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>();
  const effectiveMode = resolveShellMode(mode === "immersive" && !escape ? "default" : mode);
  return <div ref={shell} style={sidebarWidth === undefined ? undefined : { "--duya-user-sidebar-width": `${sidebarWidth}px` } as CSSProperties} data-duya-shell="" data-theme={theme} data-active-plugin={settings ? undefined : activePlugin ?? undefined}
    data-shell-mode={settings ? "default" : effectiveMode} data-settings={settings}
    data-duya-workbench-layout={titleBar ? "" : undefined} data-sidebar-collapsed={titleBar ? Boolean(sidebarCollapsed) : undefined}>
    {titleBar}
    {rail}
    {titleBar && !sidebarCollapsed && <PaneResizeHandle label={sidebarResizeLabel ?? "Resize left sidebar"}
      side="start" bounds={shell} className="duya-shell-sidebar-resize"
      onResize={width => setSidebarWidth(width === undefined ? width : Math.max(180, Math.min(width, 460)))} />}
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

export { PluginHubEmpty, PluginHubGroup, PluginHubItem, PluginHubList, PluginHubSearch } from "./plugin-hub";
export function PluginViewport({ id, hidden, children }: { id: string; hidden?: boolean; children: ReactNode }) {
  return <div data-duya-slot="viewport" data-duya-plugin={id} hidden={hidden}>{children}</div>;
}
export function ShellBanner({ role, children }: { role: "alert" | "status"; children: ReactNode }) {
  return <div className="duya-shell-banner" role={role}>{children}</div>;
}

export { shellThemeOverrideCss, type ShellThemeTokens } from "./theme-overrides";

export { HarnessSwitcher, WorkbenchTitleBar, type HarnessOption } from "./workbench-navigation";
