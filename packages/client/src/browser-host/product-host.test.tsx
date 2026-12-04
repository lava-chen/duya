/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProductHost } from "./product-host";

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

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
