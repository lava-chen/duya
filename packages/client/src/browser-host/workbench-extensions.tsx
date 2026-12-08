import React, { useEffect, useMemo, useState } from "react";
import { readWorkbenchUiDeclaration, type WorkbenchUiDeclaration } from "@duya/plugin";
import type { AgentUiPlugin, HostWorkbenchView, ShellThemeTokens } from "@duya/ui";
import type { PluginItem, SandboxView } from "./configuration";

import { RevisionPages } from "./revision-pages";

type Loaded = { id: string; declaration: WorkbenchUiDeclaration };
type OpenView = (id: string) => Promise<SandboxView>;
const none: readonly Loaded[] = [];

/** Legacy launchable views are not registrations. Only enabled, unprivileged declarations can contribute. */
export async function loadWorkbenchView(open: OpenView, id: string): Promise<Loaded | undefined> {
  try {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(id)) return;
    const view = await open(id);
    if (view.id !== id || view.scopes?.length) return;
    const declaration = readWorkbenchUiDeclaration(view.html);
    if (declaration) return { id, declaration };
  } catch {
    // Missing, disabled or invalid plug-ins are isolated from other contributions.
  }
}

export function useWorkbenchExtensions(open: OpenView | undefined, inventory: readonly PluginItem[], enabled: boolean) {
  const candidates = useMemo(() => inventory.filter(item => item.enabled && item.view && !item.builtin && !item.harness)
    .map(item => item.id).sort().slice(0, 24), [inventory]);
  const [result, setResult] = useState<{ open: OpenView; candidates: readonly string[]; values: readonly Loaded[] }>();
  useEffect(() => {
    if (!enabled || !open || candidates.length === 0) { setResult(undefined); return; }
    let live = true;
    const values = new Map<string, Loaded>();
    for (const id of candidates) void loadWorkbenchView(open, id).then(value => {
      if (!live || !value) return;
      values.set(id, value);
      setResult({ open, candidates, values: candidates.flatMap(id => values.get(id) ?? []) });
    });
    return () => { live = false; };
  }, [enabled, open, candidates]);
  return enabled && result?.open === open && result?.candidates === candidates ? result.values : none;
}

const escapeText = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const staticPolicy = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
export function resolveWorkbenchExtensions(loaded: readonly Loaded[], workbench: AgentUiPlugin["workbench"]) {
  const views: HostWorkbenchView[] = [];
  const themes: ShellThemeTokens = {};
  const presets: { id: string; title: string; light: ShellThemeTokens; dark: ShellThemeTokens }[] = [];
  if (workbench) for (const { id: pluginId, declaration } of loaded) {
    for (const view of declaration.views) {
      if (!workbench.points.includes(view.point)) continue;
      const id = `extension:${pluginId}:${view.id}`;
      if ("content" in view) {
        views.push({ id, point: view.point, title: view.title, render: sessionId =>
          <RevisionPages key={JSON.stringify([id, sessionId])} title={view.title} /> });
        continue;
      }
      const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${staticPolicy}"><style>:root{color-scheme:light dark}body{margin:.5rem;font:13px system-ui;white-space:pre-wrap;overflow-wrap:anywhere}</style><body>${escapeText(view.text)}</body>`;
      views.push({ id, point: view.point, title: view.title, render: sessionId => (
        <iframe key={JSON.stringify([id, sessionId])} title={view.title} sandbox="" referrerPolicy="no-referrer"
          srcDoc={html} style={{ width: "100%", height: "100%", border: 0, display: "block" }} />
      ) });
    }
    if (workbench.themeTokens) {
      Object.assign(themes, declaration.tokens);
      for (const theme of declaration.themes ?? []) presets.push({ ...theme, id: `${pluginId}:${theme.id}` });
    }
  }
  return { views, themes, presets };
}
