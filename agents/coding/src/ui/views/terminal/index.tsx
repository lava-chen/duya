import React, { useEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { UiExtension, UiThemeMode } from "../../extensions/types";

export interface UiTerminalHandle {
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  close(): Promise<void>;
}
export interface UiTerminalPort {
  open(options: { workspace: string; cols: number; rows: number; onData(data: string): void; onExit(code: number | null): void }): Promise<UiTerminalHandle>;
}

function TerminalPanel({ port, workspace, theme }: { port?: UiTerminalPort; workspace: string | null; theme: UiThemeMode }) {
  const element = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [status, setStatus] = useState("Starting terminal…");
  useEffect(() => {
    if (!port || !workspace || !element.current) return;
    let active = true;
    let exited = false;
    let handle: UiTerminalHandle | null = null;
    let term: Terminal | null = null;
    let observer: ResizeObserver | null = null;
    let input: { dispose(): void } | null = null;
    setStatus("Starting terminal…");
    void (async () => {
      const [{ Terminal: Xterm }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"), import("@xterm/addon-fit"),
      ]);
      if (!active || !element.current) return;
      const current = new Xterm({ cursorBlink: true, fontSize: 13, convertEol: false });
      term = current;
      terminal.current = current;
      const style = getComputedStyle(element.current);
      current.options.theme = { background: style.getPropertyValue("--surface").trim() || (themeRef.current === "dark" ? "#1e1e1e" : "#ffffff"), foreground: style.getPropertyValue("--text").trim() || (themeRef.current === "dark" ? "#eeeeee" : "#111111") };
      const fit = new FitAddon();
      current.loadAddon(fit);
      current.open(element.current);
      fit.fit();
      input = current.onData((data) => { if (handle) void handle.write(data).catch(() => { if (active) setStatus("Terminal input failed"); }); });
      const resize = () => {
        fit.fit();
        if (handle) void handle.resize(current.cols, current.rows).catch(() => { if (active) setStatus("Terminal resize failed"); });
      };
      observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
      observer?.observe(element.current);
      const opened = await port.open({ workspace, cols: current.cols, rows: current.rows, onData: (data) => { if (active) current.write(data); }, onExit: (code) => { exited = true; if (active) setStatus(`Terminal exited${code === null ? "" : ` (${code})`}`); } });
      if (!active) { void opened.close().catch(() => {}); return; }
      handle = opened;
      if (!exited) {
        setStatus("");
        resize();
        current.focus();
      }
    })().catch(() => { if (active) setStatus("Could not start terminal"); });
    return () => {
      active = false;
      observer?.disconnect(); input?.dispose(); terminal.current = null; term?.dispose();
      if (handle) void handle.close().catch(() => {});
    };
  }, [port, workspace]);
  useEffect(() => {
    const term = terminal.current;
    if (!term || !element.current) return;
    const style = getComputedStyle(element.current);
    term.options.theme = { background: style.getPropertyValue("--surface").trim() || (theme === "dark" ? "#1e1e1e" : "#ffffff"), foreground: style.getPropertyValue("--text").trim() || (theme === "dark" ? "#eeeeee" : "#111111") };
  }, [theme, workspace, port]);
  if (!port) return <p className="text-xs text-[var(--muted)]">Terminal unavailable</p>;
  if (!workspace) return <p className="text-xs text-[var(--muted)]">No active workspace</p>;
  return <div className="flex h-full min-h-0 flex-col"><div ref={element} className="min-h-0 flex-1" aria-label="Terminal" />{status && <p role="status" className="text-xs text-[var(--muted)]">{status}</p>}</div>;
}

export function createTerminalUiExtension(port?: UiTerminalPort): UiExtension {
  return { name: "builtin.ui.terminal", register(api) {
    api.registerPanelPage?.({ id: "builtin.terminal", title: "Terminal", multiInstance: true, render: (_tab, ctx) => <TerminalPanel port={port} workspace={ctx.sessions.find((session) => session.actorId === ctx.activeActorId)?.workspace ?? null} theme={ctx.theme} /> });
    api.registerRailAction?.({ id: "builtin.rail.terminal", label: "Terminal", onSelect: (ctx) => { ctx.openPanel("builtin.terminal"); } });
    api.registerCommand?.({ id: "terminal", description: "Open terminal", run: (ctx) => { ctx.openPanel("builtin.terminal"); } });
  } };
}
