/** @vitest-environment jsdom */
import React from "react";
import type { MarketplaceListing } from "@duya/plugin";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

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
  expect(within(detail).queryByRole("button", { name: "Install" })).not.toBeInTheDocument();
  expect(within(detail).getByText("Browse only")).toBeVisible();
  expect(within(detail).getByText("Install from a connected Duya Desktop or the local CLI.")).toBeVisible();
  expect(install).not.toHaveBeenCalled();
  rerender(<PluginHub {...props} marketplace={marketplace} marketplaceCanInstall />);
  const button = within(detail).getByRole("button", { name: "Install" });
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

it("labels browse-only listings and retries an unverified skill preview without stale content", async () => {
  const listing = { ...skills, installedVersion: undefined };
  const listSkills = vi.fn()
    .mockRejectedValueOnce(new Error("503"))
    .mockResolvedValue({ total: 1, items: [{ key: "guide", name: "Guide", description: "How to" }] });
  const readSkill = vi.fn().mockResolvedValue("# Guide\n\nVerified body B");
  mockNativeDialog();
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([listing]), install: vi.fn(), listSkills, readSkill }} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  expect(await screen.findByText("Browse only")).toBeVisible();
  expect(screen.queryByText("Available")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Details for Reference skills" }));
  const detail = screen.getByRole("region", { name: "Reference skills" });
  expect(await within(detail).findByRole("alert")).toHaveTextContent("Preview could not be verified.");
  expect(within(detail).queryByRole("button", { name: "Install" })).not.toBeInTheDocument();
  fireEvent.click(within(detail).getByRole("button", { name: "Retry preview" }));
  fireEvent.click(await within(detail).findByRole("button", { name: "Preview Guide" }));
  expect(await screen.findByText("Verified body B")).toBeVisible();
  expect(listSkills).toHaveBeenCalledTimes(2);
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
  await act(async () => finish());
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

function mockNativeDialog() {
  for (const [method, open] of [["showModal", true], ["close", false]] as const) {
    Object.defineProperty(HTMLDialogElement.prototype, method, {
      configurable: true, value(this: HTMLDialogElement) { this.open = open; },
    });
  }
}

const githubListing = { ...sandbox, id: "duya-official.github", publisher: "duya-official", name: "GitHub",
  kind: "skill-pack" as const, readme: "# GitHub\n\nReview pull requests." };

async function openGitHubMarketplace(remoteMcp: NonNullable<React.ComponentProps<typeof PluginHub>["remoteMcp"]>) {
  const install = vi.fn().mockResolvedValue(undefined);
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([githubListing]), install }}
    marketplaceCanInstall remoteMcp={remoteMcp} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for GitHub" }));
  return { install, app: within(screen.getByRole("region", { name: "Apps" })) };
}

it("opens first OAuth directly on install and exposes scoped tools, accounts and permissions", async () => {
  mockNativeDialog();
  let finish!: () => void;
  let connected = false;
  const connect = vi.fn(() => new Promise<void>(resolve => {
    finish = () => { connected = true; resolve(); };
  }));
  const list = vi.fn(async () => ({
    presets: [{ id: "github", browserLogin: true }],
    accounts: [
      { id: "other", preset: "other", label: "Other account", state: "connected" as const, auth: "oauth" as const,
        tools: [{ name: "other_tool" }] },
      ...(connected ? [{ id: "github-1", preset: "github", label: "GitHub", state: "connected" as const, auth: "oauth" as const,
        tools: [{ name: "pull_request_read", description: "Read a pull request." }] }] : []),
    ],
  }));
  const { install, app } = await openGitHubMarketplace({ list, connect, reconnect: vi.fn(), disconnect: vi.fn() });
  fireEvent.click(screen.getByRole("button", { name: "Install", exact: true }));
  const dialog = within(await screen.findByRole("dialog", { name: "Connect GitHub" }));
  expect(connect).toHaveBeenCalledExactlyOnceWith({ preset: "github", label: "GitHub" });
  expect(dialog.queryByLabelText(/account label/i)).not.toBeInTheDocument();
  expect(dialog.getByRole("status")).toHaveTextContent("Waiting for GitHub authorization");
  expect(dialog.queryByRole("button", { name: /access token|without connecting|browser/i })).not.toBeInTheDocument();
  expect(install).not.toHaveBeenCalled();
  await act(async () => finish());
  await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith("duya-official.github", "1.0.0"));
  await waitFor(() => expect(app.getByRole("button", { name: "View GitHub tools" })).toHaveTextContent("Connected"));
  fireEvent.click(app.getByRole("button", { name: "View GitHub tools" }));
  const tools = within(await screen.findByRole("dialog", { name: "GitHub App" }));
  expect(tools.getByText("pull_request_read")).toBeVisible();
  expect(tools.getByText("Read a pull request.")).toBeVisible();
  expect(tools.queryByText("other_tool")).not.toBeInTheDocument();
  fireEvent.click(tools.getByRole("button", { name: "Close" }));
  fireEvent.click(app.getByRole("button", { name: "GitHub options" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Manage accounts" }));
  const accounts = within(await screen.findByRole("dialog", { name: "Connected accounts" }));
  expect(accounts.getByRole("button", { name: "Manage account GitHub" })).toBeVisible();
  expect(accounts.queryByText("Other account")).not.toBeInTheDocument();
  fireEvent.click(accounts.getByRole("button", { name: "Connect another account" }));
  expect(await screen.findByLabelText("Account label (optional)")).toHaveAttribute("placeholder", "GitHub 2");
  expect(connect).toHaveBeenCalledTimes(1);
  fireEvent.click(within(screen.getByRole("dialog", {name: "Connect GitHub"})).getByRole("button", {name: "Close"}));
  fireEvent.click(within(screen.getByRole("dialog", {name: "Connected accounts"})).getByRole("button", {name: "Close"}));
  fireEvent.click(app.getByRole("button", { name: "GitHub options" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Manage permissions" }));
  expect(within(await screen.findByRole("dialog", { name: "Permissions" })).getByText("Read-only tools")).toBeVisible();
});

it("can install after a failed login and connect later from the app", async () => {
  mockNativeDialog();
  const connect = vi.fn().mockRejectedValueOnce(new Error("user declined")).mockResolvedValueOnce(undefined);
  const list = vi.fn(async () => ({ presets: [{ id: "github", browserLogin: true }], accounts: [] }));
  const { install, app } = await openGitHubMarketplace({ list, connect, reconnect: vi.fn(), disconnect: vi.fn() });
  fireEvent.click(screen.getByRole("button", { name: "Install", exact: true }));
  const dialog = within(await screen.findByRole("dialog", { name: "Connect GitHub" }));
  await dialog.findByRole("alert");
  expect(install).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Continue without connecting" }));
  await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
  fireEvent.click(app.getByRole("button", { name: "GitHub options" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Manage accounts" }));
  await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Connect GitHub" })));
  await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
  expect(install).toHaveBeenCalledTimes(1);
});

it("does not show an actionable connection on a host without the connector port", async () => {
  const github = { ...sandbox, id: "duya-official.github", publisher: "duya-official", name: "GitHub", kind: "skill-pack" as const };
  const marketplace = { list: vi.fn().mockResolvedValue([github]), install: vi.fn() };
  const props = hubProps();
  const view = render(<PluginHub {...props} marketplace={marketplace} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for GitHub" }));
  const apps = within(screen.getByRole("region", { name: "Apps" }));
  expect(apps.queryByRole("button")).not.toBeInTheDocument();
  expect(apps.getByText(/Duya Desktop with a local Kernel/)).toBeVisible();
  view.rerender(<PluginHub {...props} marketplace={marketplace} connected={false} remoteMcpNeedsConnection />);
  expect(apps.getByText("Connect to the local Kernel before adding an account.")).toBeVisible();
  expect(screen.getByRole("button", {name: "Connect to Kernel"})).toBeVisible();
});

it("uses the local skill rows with descriptions and loads remaining entries on demand", async () => {
  const listSkills = vi.fn().mockResolvedValueOnce({ total: 6, items: Array.from({length: 5}, (_, i) =>
    ({ key: `skill-${i}`, name: `Skill ${i}`, description: `Description for skill ${i}.` })) })
    .mockResolvedValueOnce({total: 6, items: [{ key: "last", name: "Last skill", description: "The last description." }]});
  const readSkill = vi.fn();
  const pdf = { ...sandbox, name: "PDF", id: "acme.pdf", kind: "skill-pack" as const };
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([pdf]), install: vi.fn(), listSkills, readSkill }} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for PDF" }));
  const preview = await screen.findByRole("button", { name: "Preview Skill 0" });
  expect(within(preview).getByText("Description for skill 0.")).toBeVisible();
  expect(readSkill).not.toHaveBeenCalled();
  expect(screen.queryByText("The last description.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show more (1)" }));
  expect(await screen.findByText("The last description.")).toBeVisible();
  expect(screen.getByText("Description for skill 0.")).toBeVisible();
  expect(listSkills.mock.calls).toEqual([["acme.pdf", "1.0.0", 0], ["acme.pdf", "1.0.0", 5]]);
});

it("shows only mounted services in MCP and manages accounts in installed GitHub settings", async () => {
  mockNativeDialog();
  const id = "duya-connection-" + "a".repeat(24);
  const list = vi.fn(async () => ({ presets: [{ id: "github", browserLogin: true }], accounts: [
    { id, preset: "github", label: "Work", state: "connected" as const, auth: "oauth" as const,
      tools: [{name:"pull_request_read", description:"Read a pull request."}, {name:"not_mounted"}] },
    { id: "other-account", preset: "github", label: "Offline", state: "unavailable" as const, auth: "oauth" as const },
  ] }));
  const connect = vi.fn();
  render(<PluginHub {...hubProps()} initialCategory="mcp"
    plugins={[{ id: "duya-official.github", name: "GitHub", enabled: true }]}
    loadMcp={async () => [{id, mounted: true, toolNames: ["pull_request_read", "list_branches"]}]}
    remoteMcp={{ list, connect, reconnect: vi.fn(), disconnect: vi.fn() }} />);
  fireEvent.click(await screen.findByRole("button", { name: "Details for GitHub · Work" }));
  const mcp = within(await screen.findByRole("dialog", { name: "GitHub · Work" }));
  expect(mcp.getByText("pull_request_read")).toBeVisible();
  expect(mcp.getByText("Read a pull request.")).toBeVisible();
  expect(mcp.getByText("List branches in a repository.")).toBeVisible();
  expect(mcp.queryByText("not_mounted")).not.toBeInTheDocument();
  expect(mcp.getByRole("group", { name: "MCP tools" })).toHaveTextContent("Read 2");
  expect(screen.queryByText("Add an account")).not.toBeInTheDocument();
  expect(screen.queryByText("Offline")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "GitHub options" })).not.toBeInTheDocument();
  fireEvent.click(mcp.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Plug-ins", exact: true }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for GitHub" }));
  fireEvent.click(await screen.findByRole("button", { name: "GitHub options" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Manage accounts" }));
  const accounts = within(await screen.findByRole("dialog", { name: "Connected accounts" }));
  expect(accounts.getByRole("button", { name: "Manage account Work" })).toBeVisible();
  expect(accounts.getByRole("button", { name: "Connect another account" })).toBeVisible();
  expect(connect).not.toHaveBeenCalled();
});

it("updates the legacy GitHub package as an app without a Skills section or a new login", async () => {
  const install = vi.fn().mockResolvedValue(undefined);
  const connect = vi.fn();
  const listSkills = vi.fn();
  const list = vi.fn(async () => ({ presets: [{ id: "github", browserLogin: true }], accounts: [
    { id: "work", preset: "github", label: "Work", auth: "oauth" as const, state: "connected" as const },
  ] }));
  const item = { ...githubListing, kind: "connector" as const, version: "0.2.0", installedVersion: "0.1.0",
    contributions: ["mcp" as const] };
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([item]), listSkills, install }}
    marketplaceCanInstall remoteMcp={{ list, connect, reconnect: vi.fn(), disconnect: vi.fn() }} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for GitHub" }));
  const detail = within(screen.getByRole("region", { name: "GitHub", exact: true }));
  expect(detail.getByRole("region", { name: "Apps" })).toBeVisible();
  expect(detail.queryByRole("region", { name: "Skills" })).not.toBeInTheDocument();
  fireEvent.click(detail.getByRole("button", { name: "Update", exact: true }));
  await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith("duya-official.github", "0.2.0"));
  expect(listSkills).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it("uses the host ClickUp account sign-in before installing its manifest-only marketplace package", async () => {
  mockNativeDialog();
  const clickup = { ...sandbox, id: "duya-official.clickup", publisher: "duya-official", name: "ClickUp",
    kind: "connector" as const, contributions: ["mcp" as const] };
  const connect = vi.fn().mockResolvedValue(undefined);
  const install = vi.fn().mockResolvedValue(undefined);
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([clickup]), install }}
    marketplaceCanInstall remoteMcp={{
      list: vi.fn().mockResolvedValue({ presets: [{ id: "clickup", browserLogin: true }], accounts: [] }),
      connect, reconnect: vi.fn(), disconnect: vi.fn(),
    }} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for ClickUp" }));
  fireEvent.click(screen.getByRole("button", { name: "Install", exact: true }));
  await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith(clickup.id, clickup.version));
  expect(connect.mock.calls[0]?.[0]).toMatchObject({ preset: "clickup" });
  expect(connect.mock.invocationCallOrder[0]).toBeLessThan(install.mock.invocationCallOrder[0]!);
});

it("installs a declarative connector before login and leaves it installed if auth is cancelled", async () => {
  mockNativeDialog();
  let installed = false;
  const install = vi.fn(async () => { installed = true; });
  const connect = vi.fn(async () => {
    expect(installed).toBe(true);
    throw new Error("authorization cancelled");
  });
  const list = vi.fn(async () => ({ presets: installed ? [{ id: "notion", name: "Notion", browserLogin: true }] : [], accounts: [] }));
  const notion = { ...githubListing, id: "duya-official.notion", name: "Notion", kind: "connector" as const, canUpdateConnector: true };
  render(<PluginHub {...hubProps()} marketplace={{ list: vi.fn().mockResolvedValue([notion]), install }}
    marketplaceCanInstall remoteMcp={{ list, connect, reconnect: vi.fn(), disconnect: vi.fn() }} />);
  fireEvent.click(screen.getByRole("button", { name: "Browse Marketplace" }));
  fireEvent.click(await screen.findByRole("button", { name: "Details for Notion" }));
  fireEvent.click(screen.getByRole("button", { name: "Install", exact: true }));
  await waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith({ preset: "notion", label: "Notion" }));
  expect(install).toHaveBeenCalledExactlyOnceWith(notion.id, notion.version);
  expect(screen.getByRole("button", { name: "Installed", exact: true })).toBeDisabled();
});
