/** @vitest-environment jsdom */
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import html from "../../../../docs/examples/workbench-ui-plugin/index.html?raw";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentUiPlugin } from "@duya/ui";
import { shellThemeOverrideCss } from "@duya/ui/shell";
import { loadWorkbenchView, resolveWorkbenchExtensions, useWorkbenchExtensions } from "./workbench-extensions";

afterEach(cleanup);

const id = "duya-test.workbench";
const entry = { id, title: "Demo", html };
const workbench: AgentUiPlugin["workbench"] = { points: ["workbench.panel/v1", "workbench.sidebar/v1"], themeTokens: true };

it("resolves one declaration into Harness-selected views and the existing color-token allowlist", async () => {
  const loaded = (await loadWorkbenchView(async () => entry, id))!;
  const result = resolveWorkbenchExtensions([loaded], workbench);
  expect(result.views.map(view => view.point)).toEqual(workbench.points);
  expect(shellThemeOverrideCss(result.themes)).toContain("--duya-accent:#2468ad;");
  expect(resolveWorkbenchExtensions([loaded], { points: ["workbench.panel/v1"] }).views).toHaveLength(1);
  expect(resolveWorkbenchExtensions([loaded], undefined)).toEqual({ views: [], themes: {}, presets: [] });
  const partial = await loadWorkbenchView(async () => ({ ...entry, html: html.replace('"accent"', '"outside-allowlist"') }), id);
  expect(shellThemeOverrideCss(resolveWorkbenchExtensions([partial!], workbench).themes)).toBe("");
});

it("ignores malformed, failed and permissioned contributions", async () => {
  for (const response of [
    { ...entry, id: "other" }, { ...entry, html: html + html }, { ...entry, html: html.replace('"version": 1', '"version": 2') },
    { ...entry, scopes: ["workspace:read" as const] },
  ]) expect(await loadWorkbenchView(async () => response, id)).toBeUndefined();
  expect(await loadWorkbenchView(async () => { throw new Error("offline"); }, id)).toBeUndefined();
});

it("revokes mounted views on disable and never mounts a result that completed after disable", async () => {
  const open = vi.fn(async () => entry);
  const on = [{ id, name: id, enabled: true, view: true }];
  const off = [{ ...on[0]!, enabled: false }];
  function Harness({ inventory, session, loader }: { inventory: typeof on; session: string; loader: typeof open }) {
    const { views } = resolveWorkbenchExtensions(useWorkbenchExtensions(loader, inventory, true), workbench);
    return <>{views.map(view => <div key={view.id}>{view.render(session)}</div>)}</>;
  }
  const view = render(<Harness inventory={on} session="one" loader={open} />);
  const first = await screen.findByTitle("Demo panel");
  expect(first).toHaveAttribute("sandbox", "");
  expect(first).toHaveAttribute("referrerpolicy", "no-referrer");
  expect(first.getAttribute("srcdoc")).toContain("Panel fixture content");
  view.rerender(<Harness inventory={on} session="two" loader={open} />);
  expect(first.isConnected).toBe(false);
  expect(screen.getByTitle("Demo panel")).not.toBe(first);
  let complete!: (value: typeof entry) => void;
  const delayed = vi.fn(() => new Promise<typeof entry>(resolve => { complete = resolve; }));
  view.rerender(<Harness inventory={on} session="two" loader={delayed} />);
  view.rerender(<Harness inventory={off} session="two" loader={delayed} />);
  complete(entry);
  await waitFor(() => expect(screen.queryByTitle("Demo panel")).toBeNull());
  expect(screen.queryByTitle("Demo sidebar")).toBeNull();
});

it("mounts validated contributions without waiting for another plug-in", async () => {
  const inventory = [
    { id: "another.slow", name: "Slow", enabled: true, view: true },
    { id, name: id, enabled: true, view: true },
  ];
  const open = (pluginId: string) => pluginId === id ? Promise.resolve(entry) : new Promise<typeof entry>(() => {});
  function Harness() {
    const { views } = resolveWorkbenchExtensions(useWorkbenchExtensions(open, inventory, true), workbench);
    return <>{views[0]?.render("test")}</>;
  }
  render(<Harness />);
  expect(await screen.findByTitle("Demo panel")).toBeTruthy();
});

it("keeps named palettes opt-in, distinct by publisher and validated for both modes", async () => {
  const themes = [{ id: "sample", title: "Sample", light: { accent: "#123456" }, dark: { accent: "#abcdff" } }];
  const payload = (items: unknown[]) => ({ ...entry, html: `<script type="application/json" id="duya-workbench-ui">${JSON.stringify({ version: 1, views: [], themes: items })}</script>` });
  const valid = (await loadWorkbenchView(async () => payload(themes), id))!;
  const unthemed = resolveWorkbenchExtensions([valid], { points: [] });
  expect(unthemed.presets).toHaveLength(0);
  const result = resolveWorkbenchExtensions([valid, { ...valid, id: "other.theme" }], workbench);
  expect(result.presets.map(preset => preset.id)).toEqual([`${id}:sample`, "other.theme:sample"]);
  expect(result.themes).toEqual({});
  expect(result.presets[0]?.dark.accent).toBe("#abcdff");
  expect(await loadWorkbenchView(async () => payload([...themes, ...themes]), id)).toBeUndefined();
  expect(await loadWorkbenchView(async () => payload([{ ...themes[0], dark: { accent: "not a color" } }]), id)).toBeUndefined();
});
