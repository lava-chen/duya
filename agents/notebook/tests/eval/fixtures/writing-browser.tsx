import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import type { HostContext } from "@duya/ui";
import "@duya/ui/styles.css";
import { ActivityRail, PluginViewport, ShellFrame, WorkbenchTitleBar } from "@duya/ui/shell";
import type { NeuralAuditEvent, NeuralAuditResult } from "../../../src/protocol.js";
import { NotebookView, notebookUi } from "../../../src/ui/index.js";

const original = {
  "docs/Draft.md": "# 水文笔记\r\n\r\n这里开始写作。\r\n",
  "Reference.md": "# 参考\n",
  "Links.md": "# 链接\n\n[打开参考](Reference.md#参考) · [外部网站](https://example.org)\n",
};

let saves: Array<{ id: string; ok: boolean }> = [];
let fileChanges: Array<{ id: string; ok: boolean }> = [];
let evaluations: NeuralAuditResult[] = [];
let currentAudit: NeuralAuditEvent | undefined;
const listeners = new Set<() => void>();
const diskKey = (name: string) => `browser-fixture:${name}`;
function read(name: string) {
  const source = localStorage.getItem(diskKey(name)) ?? original[name as keyof typeof original];
  if (source === undefined) throw new Error("Not found");
  return source;
}

function files() {
  const prefix = diskKey("");
  return [...new Set([...Object.keys(original), ...Object.keys(localStorage)
    .filter(key => key.startsWith(prefix) && key.endsWith(".md")).map(key => key.slice(prefix.length))])].sort();
}
async function hash(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return "sha256:" + Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}

const fixture = {
  reload: () => location.reload(),
  disk: read,
  files,
  replaceFromOutside: (file: string, body: string) => localStorage.setItem(diskKey(file), body),
  source: () => fixture.view().state.doc.toString(),
  view: () => EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!,
  auditRequests: 0,
  awaitingReview: () => Boolean(currentAudit),
  pendingTier: () => currentAudit?.tier,
  deliverReview: () => {
    if (currentAudit?.tier !== "slow") throw new Error("No slow review requested");
    const event = currentAudit;
    evaluations = [...evaluations, { request_id: event.request_id, suggestions: [{
      suggestion_id: "summary-test", doc_id: event.doc_id, base_rev: event.rev, block_id: "line-1",
      line_number: 1, title: "补足依据", note: "可以在标题下说明采样范围。", anchor: event.snapshot.split("\n")[0],
    }] }];
    for (const listener of listeners) listener();
  },
  deliverMath: () => {
    if (!currentAudit) throw new Error("No review requested");
    const event = currentAudit;
    const source = event.snapshot.split("\n")[event.line - 1];
    const from = source.indexOf("x^2");
    if (from < 0) throw new Error("Review target lacks an expression");
    evaluations = [...evaluations, { request_id: event.request_id, suggestions: [],
      patch: { patch_id: "synthetic-math", doc_id: event.doc_id, base_rev: event.rev, block_id: `line-${event.line}`, tier: "L1_SILENT",
        edits: [{ from_offset: from, to_offset: from + 3, expected_text: "x^2", replacement: "$x^2$", category: "latex" }] } }];
    for (const listener of listeners) listener();
  },
  created: 0,
  modelOpens: 0,
  external: [] as string[],
  writes: 0,
};

const port = {
  workspaceBinding: () => ({}),
  listSessionSummaries: async () => localStorage.getItem("browser-fixture:bound") ? [{
    actorId: "vault", protocol: "duya.notebook/v1", title: localStorage.getItem("browser-fixture:bound") ?? "", workspace: "/fixture/my-notes", status: "IDLE",
  }] : [],
  createSession: async ({ metadata }: { metadata: { title: string } }) => {
    fixture.created++;
    if (metadata.title.startsWith("Notebook writing assistance")) return { actor_id: "model" };
    localStorage.setItem("browser-fixture:bound", metadata.title);
    return { actor_id: "vault" };
  },
  listWorkspaceFiles: async (_: string, folder: string) => {
    const child = folder ? `${folder}/` : "";
    const rows = new Map<string, { name: string; kind: string }>();
    for (const path of files()) {
      if (!path.startsWith(child)) continue;
      const [name, ...rest] = path.slice(child.length).split("/");
      rows.set(name, { name, kind: rest.length ? "dir" : "file" });
    }
    return { entries: [...rows.values()], next_cursor: null };
  },
  readWorkspaceFile: async (_: string, path: string) => read(path),
  openSession: async (actor: string) => {
    if (actor === "model") fixture.modelOpens++;
    return {
      close: async () => {},
    store: {
      getSnapshot: () => ({ vaultSaves: saves, vaultFiles: fileChanges, auditResults: evaluations }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    },
    send: async (event: { type: string; action?: string; id: string; path: string; target?: string; doc_id: string; content: string; guard: { id: string; etag: string }; request_id: string }) => {
      if (event.type === "doc.save") {
        fixture.writes++;
        let current: string | undefined;
        try { current = read(event.doc_id); } catch { current = localStorage.getItem(diskKey(event.doc_id)) ?? undefined; }
        const ok = event.guard.etag === null ? current === undefined : current !== undefined && await hash(current) === event.guard.etag;
        if (ok) localStorage.setItem(diskKey(event.doc_id), event.content);
        saves = [...saves, { id: event.guard.id, ok }];
      } else if (event.type === "vault.file") {
        const source = localStorage.getItem(diskKey(event.path));
        const allowed = source !== null && (event.action === "trash" || Boolean(event.target && !files().includes(event.target)));
        if (allowed) {
          localStorage.setItem(diskKey(event.action === "trash" ? `.trash/notebook/${event.id}/${event.path.split("/").at(-1)}` : event.target!), source);
          localStorage.removeItem(diskKey(event.path));
        }
        fileChanges = [...fileChanges, { id: event.id, ok: allowed }];
      } else if (event.type === "editor.audit") {
        fixture.auditRequests++;
        const audit = event as unknown as NeuralAuditEvent;
        if (audit.tier === "fast" && !audit.snapshot.split("\n")[audit.line - 1]?.includes("x^2")) {
          evaluations = [...evaluations, { request_id: audit.request_id, suggestions: [] }];
        } else currentAudit = audit;
      }
      for (const listener of listeners) listener();
    },
    };
  },
};

const theme = new URLSearchParams(location.search).get("theme") === "light" ? "light" : "dark";
document.documentElement.dataset.theme = theme;
Object.assign(window, { fixture });
const host = {
  sessions: { ...port, withPresentation: () => port },
  bridge: { chooseDirectory: async () => "/fixture/my-notes", openExternal: async (url: string) => { fixture.external.push(url); } },
  canCreateLocalSessions: true,
  config: { models: async () => ({
    profiles: [{ id: "existing-writing", modelId: "Writing model", providerId: "fixture", accountId: "fixture" }],
    accounts: [{ accountId: "fixture", label: "Fixture", providerId: "fixture" }],
  }) },
  locale: "zh-CN", theme, notify() {},
} as unknown as HostContext;
const NotebookPreferences = notebookUi.SettingsView!;
function HostedNotebook() {
  const [mount, setMount] = useState<HTMLDivElement | null>(null);
  const [titleActionsMount, setTitleActionsMount] = useState<HTMLDivElement | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [settings, setSettings] = useState(false);
  return <ShellFrame theme={theme} activePlugin="builtin:duya-notebook" sidebarCollapsed={collapsed} settings={settings}
    rail={<ActivityRail label="笔记工作区"><div hidden={settings} ref={setMount} /></ActivityRail>}
    titleBar={<WorkbenchTitleBar title={settings ? "设置" : "Notebook"}
      menu={<button type="button" onClick={() => setSettings(value => !value)}>设置</button>}
      sidebar={{ label: "切换侧栏", expanded: !collapsed, onClick: () => setCollapsed(value => !value) }}
      back={{ label: "后退" }} forward={{ label: "前进" }}
      actions={<div ref={setTitleActionsMount} className="duya-window-actions" hidden={settings} />} />}>
    <PluginViewport id="builtin:duya-notebook" hidden={settings}>
      {mount && <NotebookView host={{ ...host, sidebar: { mount, titleActionsMount: titleActionsMount ?? undefined, reportNavigation() {} } }} />}
    </PluginViewport>
    {settings && <div className="duya-settings-page"><NotebookPreferences host={host} /></div>}
  </ShellFrame>;
}
const hosted = new URLSearchParams(location.search).has("hosted");
createRoot(document.getElementById("root")!).render(hosted ? <HostedNotebook /> : <NotebookView host={host} />);
