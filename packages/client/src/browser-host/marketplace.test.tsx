/** @vitest-environment jsdom */
import React from "react";
import type { MarketplaceListing } from "@duya/plugin";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PluginHub } from "./plugin-hub";

const sandbox = {
  id: "acme.notes", version: "1.0.0", name: "Notes Panel", description: "A pocket reference",
  publisher: "Acme", kind: "sandbox-view", availability: "installable",
} satisfies MarketplaceListing;
const legacy = {
  id: "acme.old", version: "1.1.0", name: "Older extension", description: "Old listing",
  publisher: "Legacy Labs", kind: "legacy", availability: "migration-required", reason: "No verified bundle",
} satisfies MarketplaceListing;
const skills = {
  id: "acme.reference", version: "1.2.0", installedVersion: "1.1.0", name: "Reference skills",
  description: "Reusable guidelines", publisher: "Acme", kind: "skill-pack", availability: "installable",
} satisfies MarketplaceListing;

const hubProps = () => ({
  zh: false, connected: true, connecting: false, refreshing: false, plugins: [],
  open: vi.fn(), connect: vi.fn(), refresh: vi.fn(), toggle: vi.fn(),
});

afterEach(cleanup);

it("does not show Marketplace when the host has no catalog", () => {
  render(<PluginHub {...hubProps()} />);
  expect(screen.queryByRole("button", { name: "Browse Marketplace" })).not.toBeInTheDocument();
});

it("switches between browsing and managing from the right of the search toolbar", async () => {
  const list = vi.fn().mockResolvedValue([sandbox]);
  render(<PluginHub {...hubProps()} marketplace={{ list, install: vi.fn() }} />);
  const browse = screen.getByRole("button", { name: "Browse Marketplace", exact: true });
  const toolbar = screen.getByRole("searchbox").closest(".duya-hub-toolbar");
  expect(toolbar?.lastElementChild).toBe(browse);
  expect(browse).not.toHaveAttribute("aria-pressed");
  expect(within(screen.getByRole("group", { name: "Category" })).queryByRole("button", { name: "Browse Marketplace" })).not.toBeInTheDocument();
  fireEvent.click(browse);
  expect(await screen.findByRole("button", { name: "Details for Notes Panel" })).toBeInTheDocument();
  const manage = within(toolbar as HTMLElement).getByRole("button", { name: "Manage", exact: true });
  expect(toolbar?.lastElementChild).toBe(manage);
  fireEvent.click(manage);
  expect(screen.queryByRole("searchbox", { name: "Search the marketplace" })).not.toBeInTheDocument();
  expect(within(toolbar as HTMLElement).getByRole("button", { name: "Browse Marketplace", exact: true })).toBeInTheDocument();
  expect(list).toHaveBeenCalledTimes(1);
});

it("loads lazily, searches publishers, and installs only after explicit review", async () => {
  const props = hubProps();
  const list = vi.fn().mockResolvedValue([sandbox, legacy, skills]);
  const install = vi.fn().mockResolvedValue(undefined);
  render(<PluginHub {...props} marketplace={{ list, install }} marketplaceCanInstall />);
  expect(list).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  expect(await screen.findByRole("button", { name: "Details for Notes Panel" })).toBeInTheDocument();
  fireEvent.change(screen.getByRole("searchbox", { name: "Search the marketplace" }), { target: { value: "legacy labs" } });
  expect(screen.queryByRole("button", { name: "Details for Notes Panel" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Details for Older extension" }));
  let detail = screen.getByRole("region", { name: "Older extension" });
  expect(within(detail).getByText("No verified bundle")).toBeInTheDocument();
  expect(within(detail).queryByRole("button", { name: "Install" })).not.toBeInTheDocument();
  fireEvent.click(within(detail).getByRole("button", { name: "Back to Marketplace" }));
  fireEvent.change(screen.getByRole("searchbox", { name: "Search the marketplace" }), { target: { value: "Acme" } });
  fireEvent.click(screen.getByRole("button", { name: "Details for Notes Panel" }));
  detail = screen.getByRole("region", { name: "Notes Panel" });
  expect(within(detail).getByText("Sandboxed view")).toBeInTheDocument();
  expect(install).not.toHaveBeenCalled();
  fireEvent.click(within(detail).getByRole("button", { name: "Install" }));
  expect(install).toHaveBeenCalledExactlyOnceWith("acme.notes", "1.0.0");
  expect(await within(detail).findByRole("button", { name: "Installed" })).toBeDisabled();
  expect(props.refresh).toHaveBeenCalledTimes(1);
  expect(props.open).not.toHaveBeenCalled();
});

it("shows a different installed version without offering to replace it", async () => {
  const install = vi.fn();
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([skills]), install }} marketplaceCanInstall />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for Reference skills" }));
  const detail = screen.getByRole("region", { name: "Reference skills" });
  expect(within(detail).getByText("1.1.0")).toBeInTheDocument();
  expect(within(detail).getByText("1.2.0")).toBeInTheDocument();
  expect(within(detail).getByText(/In-app upgrades are not supported/)).toBeInTheDocument();
  expect(within(detail).getByRole("button", { name: "Update unavailable" })).toBeDisabled();
  expect(install).not.toHaveBeenCalled();
});

it("blocks installation remotely and preserves errors for a retry", async () => {
  const props = hubProps();
  const install = vi.fn().mockRejectedValueOnce(new Error("Release hash mismatch")).mockResolvedValue(undefined);
  const marketplace = { list: vi.fn().mockResolvedValue([sandbox]), install };
  const { rerender } = render(<PluginHub {...props} marketplace={marketplace} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for Notes Panel" }));
  const detail = screen.getByRole("region", { name: "Notes Panel" });
  const button = within(detail).getByRole("button", { name: "Install" });
  expect(button).toBeDisabled();
  expect(within(detail).getByText("Install from a connected Duya Desktop or the local CLI.")).toBeVisible();
  expect(install).not.toHaveBeenCalled();
  rerender(<PluginHub {...props} marketplace={marketplace} marketplaceCanInstall />);
  fireEvent.click(button);
  expect(await within(detail).findByRole("alert")).toHaveTextContent("Release hash mismatch");
  expect(props.refresh).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(props.refresh).toHaveBeenCalledOnce());
});

it("shows a catalog error and retries without remounting the Plugin Hub", async () => {
  const list = vi.fn().mockRejectedValueOnce(new Error("Catalog unavailable")).mockResolvedValueOnce([sandbox]);
  render(<PluginHub {...hubProps()} marketplace={{ list, install: vi.fn() }} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Catalog unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("button", { name: "Details for Notes Panel" })).toBeInTheDocument();
});

it("does not start a second install while the selected release is downloading", async () => {
  let finish!: () => void;
  const downloading = new Promise<void>(resolve => { finish = resolve; });
  const install = vi.fn(() => downloading);
  const props = hubProps();
  render(<PluginHub {...props} marketplace={{ list: vi.fn().mockResolvedValue([sandbox]), install }} marketplaceCanInstall />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for Notes Panel" }));
  const detail = screen.getByRole("region", { name: "Notes Panel" });
  const button = within(detail).getByRole("button", { name: "Install" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(install).toHaveBeenCalledTimes(1);
  expect(button).toBeDisabled();
  expect(within(detail).getByRole("button", { name: "Back to Marketplace" })).toBeDisabled();
  finish();
  expect(await within(detail).findByRole("button", { name: "Installed" })).toBeDisabled();
});

it("puts one package in every applicable facet and preserves its facet, search, and focus on back", async () => {
  const mixed = {
    ...sandbox, name: "Workbench Suite", id: "acme.suite",
    contributions: ["ui", "harness", "skill", "theme", "provider", "mcp"] as const,
  };
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([sandbox, legacy, skills, mixed]), install: vi.fn() }} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  await screen.findByRole("button", { name: "Details for Workbench Suite" });
  const facets = screen.getByRole("group", { name: "Marketplace contributions" });
  expect(within(facets).getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(within(facets).getByRole("button", { name: "Harness" }));
  expect(screen.getByRole("button", { name: "Details for Workbench Suite" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Details for Older extension" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Details for Notes Panel" })).not.toBeInTheDocument();
  fireEvent.click(within(facets).getByRole("button", { name: "Capabilities" }));
  expect(screen.getByRole("button", { name: "Details for Reference skills" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Details for Workbench Suite" })).toBeInTheDocument();
  fireEvent.click(within(facets).getByRole("button", { name: "Appearance" }));
  expect(screen.getByRole("button", { name: "Details for Notes Panel" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Details for Reference skills" })).not.toBeInTheDocument();
  const search = screen.getByRole("searchbox", { name: "Search the marketplace" });
  fireEvent.change(search, { target: { value: "suite" } });
  const row = screen.getByRole("button", { name: "Details for Workbench Suite" });
  row.focus();
  fireEvent.click(row);
  const detail = screen.getByRole("region", { name: "Workbench Suite" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Details for Workbench Suite" })).not.toBeInTheDocument();
  expect(within(detail).getByRole("heading", { name: "Workbench Suite" })).toHaveFocus();
  expect(within(within(detail).getByRole("region", { name: "Harness" })).getByText("Agent harness")).toBeVisible();
  expect(within(within(detail).getByRole("region", { name: "Appearance" })).getByText("Theme")).toBeVisible();
  expect(within(within(detail).getByRole("region", { name: "Capabilities" })).getByText("MCP")).toBeVisible();
  expect(within(detail).getByText(/Installation does not grant permissions/)).toBeVisible();
  fireEvent.click(within(detail).getByRole("button", { name: "Back to Marketplace" }));
  expect(row).toHaveFocus();
  expect(search).toHaveValue("suite");
  expect(within(facets).getByRole("button", { name: "Appearance" })).toHaveAttribute("aria-pressed", "true");
});

it("renders the reviewed README inline without loading images, activating links, or inserting HTML", async () => {
  const withReadme = {
    ...sandbox,
    readme: "# Quick start\n\n- Open the panel\n\n![Screenshot](https://invalid.example/pixel.png)\n\n" +
      "[Project website](https://invalid.example/)\n\n<img src='https://invalid.example/pixel.png'>",
  };
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([withReadme]), install: vi.fn() }} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for Notes Panel" }));
  const readme = screen.getByRole("region", { name: "README" });
  expect(within(readme).getByRole("heading", { name: "Quick start" })).toBeVisible();
  expect(within(readme).getByText("Open the panel")).toBeVisible();
  expect(within(readme).getByText("Screenshot")).toBeVisible();
  expect(within(readme).getByText("Project website")).toBeVisible();
  expect(readme.querySelector("a, img")).toBeNull();
});

it("starts the official GitHub browser connection from Install without requesting a secret", async () => {
  // jsdom does not implement the native dialog methods.
  HTMLDialogElement.prototype.showModal ??= function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close ??= function () { this.removeAttribute("open"); };
  const github = { id: "duya-official.github", publisher: "duya-official", version: "0.2.0", name: "GitHub",
    description: "Official connector", kind: "connector", availability: "installable" } satisfies MarketplaceListing;
  let finish!: () => void;
  const connect = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const install = vi.fn().mockResolvedValue(undefined);
  const remoteMcp = { list: vi.fn().mockResolvedValue({ presets: [{ id: "github", browserLogin: true }], accounts: [] }),
    connect, reconnect: vi.fn(), disconnect: vi.fn() };
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([github]), install }} marketplaceCanInstall remoteMcp={remoteMcp} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for GitHub" }));
  fireEvent.click(screen.getByRole("button", { name: "Install", exact: true }));
  await waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith({ preset: "github", label: "GitHub" }));
  expect(install).not.toHaveBeenCalled();
  expect(screen.queryByLabelText(/personal access token|secret|client id/i)).not.toBeInTheDocument();
  finish();
  await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith("duya-official.github", "0.2.0"));
});
