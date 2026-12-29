/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProductHost } from "./product-host";

afterEach(() => {
  cleanup(); localStorage.clear(); vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

it("mounts only one Plugin Hub in settings, including from the Harness switcher", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  const connect = vi.fn().mockResolvedValue(undefined);
  render(<ProductHost target="web" connect={connect} bridge={{ openExternal: vi.fn() }} />);
  await waitFor(() => expect(connect).toHaveBeenCalled());
  const categories = await screen.findByRole("navigation", { name: "Settings categories" });
  expect(within(categories).getByRole("button", { name: "Plug-ins" })).toHaveAttribute("aria-current", "page");
  expect(screen.getAllByRole("heading", { name: "Plugin Hub" })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Agent Harness" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "Skills" }));
  expect(screen.getByRole("button", { name: "Filter by source" })).toBeTruthy();
  fireEvent.click(within(categories).getByRole("button", { name: "Appearance" }));
  expect(screen.queryByRole("heading", { name: "Plugin Hub" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Switch Harness" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Plugin Hub" }));
  expect(screen.getAllByRole("heading", { name: "Plugin Hub" })).toHaveLength(1);
  expect(within(categories).getByRole("button", { name: "Plug-ins" })).toHaveAttribute("aria-current", "page");
});

it("restores an installed Harness instead of showing the Hub", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  const harnesses = ["a", "b"].map(id => ({
    manifest: { id, name: id.toUpperCase(), agent: { harnessName: id } },
    load: vi.fn(),
  }));
  localStorage.setItem("duya.lastHarness", "b");
  const view = render(<ProductHost target="web" connect={async () => undefined} bridge={{ openExternal: vi.fn() }}
    bundledPlugins={harnesses} />);
  await waitFor(() => expect(view.container.querySelector("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "b"));
  expect(screen.queryByRole("heading", { name: "Plugin Hub" })).toBeNull();
  expect(localStorage.getItem("duya.lastHarness")).toBe("b");
  view.unmount();

  const fallback = render(<ProductHost target="web" connect={async () => undefined} bridge={{ openExternal: vi.fn() }}
    bundledPlugins={[harnesses[0]]} />);
  await waitFor(() => expect(fallback.container.querySelector("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "a"));
  expect(localStorage.getItem("duya.lastHarness")).toBe("a");
});

it("opens selected plug-in settings without switching workbenches and persists its enable switch", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  localStorage.setItem("duya.lastHarness", "coding");
  let disabled: string[] = [];
  const call = vi.fn(async (operation: string, params?: { id?: string; enabled?: boolean }) => {
    if (operation === "config.plugins.preferences") return { disabled };
    if (operation === "config.plugins.toggle") {
      disabled = params?.enabled ? [] : [params!.id!];
      return [];
    }
    return [];
  });
  const plugins = [
    { id: "coding", name: "Coding" }, { id: "notebook", name: "Notebook" },
  ].map(({ id, name }) => ({
    manifest: { id, name, version: "0.1.0", agent: { harnessName: id } },
    load: vi.fn(async () => ({
      id, name, View: () => <p>{name} workbench</p>,
      SettingsView: () => <p>{name} preferences</p>,
    })),
  }));
  const connect: React.ComponentProps<typeof ProductHost>["connect"] = async () => ({
    mode: "embedded", address: "fixture", kernel: { call, close: vi.fn() } as never,
  });
  render(<ProductHost target="desktop" connect={connect} bridge={{ openExternal: vi.fn() }} bundledPlugins={plugins} />);
  await screen.findByText("Coding workbench");
  fireEvent.click(screen.getByRole("button", { name: "Switch Harness" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Plugin Hub" }));
  expect(screen.queryByText("Coding preferences")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: /Details for Notebook/ }));
  expect(await screen.findByRole("heading", { name: "Notebook", level: 1 })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("0.1.0")).toBeTruthy();
  const preferences = await screen.findByText("Notebook preferences");
  expect(preferences.compareDocumentPosition(screen.getByText("Identifier")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(preferences.compareDocumentPosition(screen.getByRole("switch", { name: "Enable plug-in" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText("Coding preferences")).toBeNull();
  expect(screen.queryByText("Notebook workbench")).toBeNull();
  expect(screen.getByText("Coding workbench")).toBeTruthy();
  fireEvent.click(screen.getByRole("switch", { name: "Enable plug-in" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "Enable plug-in" })).not.toBeChecked());
  expect(call).toHaveBeenCalledWith("config.plugins.toggle", { id: "notebook", enabled: false, target: "desktop", bundled: true });
  fireEvent.click(screen.getByRole("button", { name: "Back to plug-ins" }));
  expect(screen.getByRole("heading", { name: "Plugin Hub" })).toBeTruthy();
  expect(screen.queryByText("Notebook preferences")).toBeNull();
});

it.each([true, false])("permits connector account UI for an attached local Kernel, not a remote one (%s)", async local => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  const prototype = HTMLDialogElement.prototype;
  for (const [method, open] of [["showModal", true], ["close", false]] as const) {
    Object.defineProperty(prototype, method, { configurable: true, value(this: HTMLDialogElement) { this.open = open; } });
  }
  const call = vi.fn(async (operation: string) => operation === "resources.list" ? { resources: [] }
    : operation === "config.plugins.preferences" ? { disabled: [] } : []);
  const list = vi.fn().mockResolvedValue({ presets: [{ id: "github", name: "GitHub", browserLogin: true }], accounts: [] });
  const connectAccount = vi.fn().mockResolvedValue(undefined);
  render(<ProductHost target="desktop" connect={async () => ({
    mode: "external", address: "fixture", canManageLocalConnectors: local, kernel: { call, close: vi.fn() } as never,
  })} bridge={{ openExternal: vi.fn() }}
    remoteMcp={{ list, connect: connectAccount, reconnect: vi.fn(), disconnect: vi.fn() }} />);
  fireEvent.click(await screen.findByRole("button", { name: "MCP", exact: true }));
  if (!local) {
    expect(await screen.findByText("Connect tools with MCP")).toBeVisible();
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Manage GitHub connector" })).not.toBeInTheDocument();
    return;
  }
  fireEvent.click(await screen.findByRole("button", { name: "Manage GitHub connector" }));
  fireEvent.click(await screen.findByRole("button", { name: "Connect GitHub" }));
  await waitFor(() => expect(connectAccount).toHaveBeenCalledWith({ preset: "github", label: "GitHub" }));
});

it("opens an enabled standalone bundled workbench from the switcher without treating it as a Harness", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  const call = vi.fn(async (operation: string) => operation === "config.plugins.preferences" ? { disabled: ["hidden"] } : []);
  const plugins = [
    { manifest: { id: "coding", name: "Coding", agent: { harnessName: "coding" } },
      load: async () => ({ id: "coding", name: "Coding", View: () => <p>Coding workbench</p> }) },
    { manifest: { id: "memory", name: "Dreaming" },
      load: async () => ({ id: "memory", name: "Dreaming", View: () => <p>Memory workbench</p> }) },
    { manifest: { id: "hidden", name: "Disabled workbench" }, load: vi.fn() },
    { manifest: { id: "settings", name: "Settings-only", contributes: { ui: { settingsOnly: true as const } } }, load: vi.fn() },
  ];
  render(<ProductHost target="desktop" connect={async () => ({
    mode: "embedded", address: "fixture", kernel: { call, close: vi.fn() } as never,
  })} bridge={{ openExternal: vi.fn() }} bundledPlugins={plugins} />);
  await screen.findByText("Coding workbench");
  fireEvent.click(screen.getByRole("button", { name: "Switch Harness" }));
  const item = await screen.findByRole("menuitemcheckbox", { name: "Dreaming" });
  expect(screen.queryByText("Settings-only")).toBeNull();
  expect(screen.queryByText("Disabled workbench")).toBeNull();
  fireEvent.click(item);
  await screen.findByText("Memory workbench");
  expect(localStorage.getItem("duya.lastHarness")).toBe("coding");
});

it("keeps a blocked last Harness selected and shows its reason instead of falling back to Coding", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  localStorage.setItem("duya.lastHarness", "thirdparty.aurora");
  const localHarnesses = {
    list: vi.fn(async () => [{ id: "thirdparty.aurora", name: "Aurora Harness", version: "1.0.0", harnessName: "aurora-harness",
      active: true, launchStatus: { ok: false as const, reason: "Harness bytes changed after trust approval or are no longer trusted." } }]),
    install: vi.fn(), mutate: vi.fn(),
  };
  const call = vi.fn(async (operation: string) => {
    if (operation === "config.plugins.list") return [{ id: "thirdparty.aurora", name: "Aurora Harness", version: "1.0.0",
      enabled: true, view: true, harness: "aurora-harness" }];
    if (operation === "config.plugins.preferences") return { disabled: [] };
    return [];
  });
  const coding = { manifest: { id: "builtin:duya-coding", name: "Coding", agent: { harnessName: "duya-coding" } },
    load: async () => ({ id: "builtin:duya-coding", name: "Coding", View: () => <p>Coding workbench</p> }) };
  const view = render(<ProductHost target="desktop" connect={async () => ({
    mode: "embedded", address: "fixture", kernel: { call, close: vi.fn() } as never,
  })} bridge={{ openExternal: vi.fn() }} bundledPlugins={[coding]} localHarnesses={localHarnesses as never} />);
  const alert = await screen.findByText(/Harness blocked:/);
  expect(alert.textContent).toContain("Harness bytes changed after trust approval or are no longer trusted.");
  expect(view.container.querySelector("[data-duya-shell]")).not.toHaveAttribute("data-active-plugin", "builtin:duya-coding");
  expect(screen.queryByText("Coding workbench")).toBeNull();
  expect(localStorage.getItem("duya.lastHarness")).toBe("thirdparty.aurora");
});
