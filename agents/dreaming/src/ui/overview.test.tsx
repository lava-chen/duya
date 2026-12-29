/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HostContext } from "@duya/ui";
import dreaming from "./index";
afterEach(cleanup);

it("opens on the overview, routes approved changes to files, and keeps one Desktop sidebar", async () => {
  const sidebar = document.createElement("aside");
  document.body.append(sidebar);
  const port = vi.fn(async (op: string, args?: unknown) => {
    if (op === "scopes") return [{ id: "personal" }, { id: "field", path: "/fixture/research" }];
    if (op === "overview") return { version: 3, revocations: 1,
      changes: [{ kind: "updated", version: 3, key: "delivery.utc", path: "wiki/utc.md", value: "Use UTC windows.", previous: "Use local time.",
        sources: [{ session: "session-12", entry: "entry-2" }] }] };
    if (op === "published-files") return { version: 3, epoch: 1, entries: 1, paths: ["summary.md", "wiki/utc.md"], nextOffset: null };
    if (op === "published-file") return { path: (args as { path: string }).path, content: "## Canonical UTC memory" };
    throw new Error("Unexpected operation");
  });
  const view = render(<dreaming.View host={{ locale: "en", pluginService: port,
    sidebar: { mount: sidebar } } as HostContext} />);
  try {
    await screen.findByRole("heading", { name: "Memory overview" });
    expect(await screen.findByText("Use UTC windows.", { selector: "summary p" })).toBeTruthy();
    expect(within(sidebar).getByRole("button", { name: "Overview" }).getAttribute("aria-current")).toBe("page");
    await within(sidebar).findByRole("navigation", { name: "Memory files navigation" });
    expect(within(view.container).queryByRole("navigation", { name: "Memory files navigation" })).toBeNull();
    expect(port.mock.calls.some(([op]) => op === "published-file")).toBe(false);
    fireEvent.click(screen.getByText("delivery.utc"));
    expect(screen.getByText("Use local time.")).toBeTruthy();
    expect(screen.getByText("session-12 / entry-2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open memory file" }));
    await screen.findByRole("heading", { name: "Canonical UTC memory" });
    expect(port).toHaveBeenCalledWith("published-file", { scopeId: "personal", path: "wiki/utc.md", version: 3, epoch: 1 });
  } finally { view.unmount(); sidebar.remove(); }
});

it("shows a pending candidate at the top and uses the existing review flow for the selected workspace", async () => {
  const sidebar = document.createElement("aside");
  document.body.append(sidebar);
  const port = vi.fn(async (op: string, args?: unknown) => {
    if (op === "scopes") return [{ id: "personal" }, { id: "field", path: "/fixture/research" }];
    if (op === "overview") return { version: 0, revocations: 0, changes: [],
      job: (args as { scopeId: string }).scopeId === "field"
        ? { running: false, enabled: true, pending: true, finished: 1234, outcome: "candidate" } : undefined };
    if (op === "published-files") return { version: 0, epoch: 0, entries: 0, paths: ["summary.md"], nextOffset: null };
    if (op === "review") return { status: { pending_candidate_id: "candidate" } };
    return [];
  });
  const view = render(<dreaming.View host={{ locale: "en", pluginService: port, sidebar: { mount: sidebar } } as HostContext} />);
  try {
    await within(sidebar).findByRole("option", { name: "/fixture/research" });
    fireEvent.change(within(sidebar).getByRole("combobox", { name: "Memory scope" }), { target: { value: "field" } });
    const review = await screen.findByRole("button", { name: "Review candidate" });
    expect(screen.getByText("Automatic reflection is on")).toBeTruthy();
    expect(screen.queryByText(/Next eligible check/)).toBeNull();
    fireEvent.click(review);
    await screen.findByRole("heading", { name: "Reflection and review" });
    expect(port).toHaveBeenCalledWith("review", { scopeId: "field" });
  } finally { view.unmount(); sidebar.remove(); }
});

it("previews the exact workspace and remote route before granting permission, then shows actual scheduling data", async () => {
  const chooseDirectory = vi.fn(async () => "/work/new");
  let active = false;
  const port = vi.fn(async (op: string, _args?: unknown) => {
    if (op === "onboarding-status") return active
      ? { state: "scheduled", workspace: "/work/new", scopeId: "new", nextCheck: 1770000000000 }
      : { state: "paused", workspace: "/work/old" };
    if (op === "onboarding-preview") return { workspace: "/work/new", replacesWorkspace: "/work/old",
      modelLabel: "Test provider / model", endpoint: "https://model.example/v1", local: false, approval: "exact-route" };
    if (op === "onboarding-start") {
      active = true;
      return { state: "scheduled", workspace: "/work/new", scopeId: "new", nextCheck: 1770000000000 };
    }
    if (op === "onboarding-pause") {
      active = false;
      return { state: "paused", workspace: "/work/new" };
    }
    if (op === "scopes") return [];
    if (op === "overview") return { version: 0, revocations: 0, changes: [] };
    if (op === "published-files") return { version: 0, epoch: 0, entries: 0, paths: [], nextOffset: null };
    return undefined;
  });
  render(<dreaming.View host={{ locale: "en", pluginService: port, bridge: { chooseDirectory } } as unknown as HostContext} />);
  fireEvent.click(await screen.findByRole("button", { name: "Change workspace" }));
  const start = await screen.findByRole("button", { name: "Authorize and start" });
  expect(port).toHaveBeenCalledWith("onboarding-preview", { workspace: "/work/new" });
  expect(port.mock.calls.some(([op]) => op === "onboarding-start")).toBe(false);
  expect(screen.getByText("https://model.example/v1")).toBeTruthy();
  expect(screen.getByText(/remote model/)).toBeTruthy();
  expect(screen.getByText(/previous workspace:.*\/work\/old/)).toBeTruthy();
  expect(screen.queryByText(/Next check/)).toBeNull();
  const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  fireEvent.click(checkbox);
  fireEvent.click(start);
  expect(await screen.findByText(/Next check/)).toBeTruthy();
  expect(port).toHaveBeenCalledWith("onboarding-start", { workspace: "/work/new", approval: "exact-route", autoPublish: true });
  fireEvent.click(screen.getByRole("button", { name: "Pause" }));
  expect(port).toHaveBeenCalledWith("onboarding-pause", { workspace: "/work/new" });
  await screen.findByText(/· Paused/);
});

it("keeps the workspace unauthorized if model preview fails", async () => {
  const port = vi.fn(async (op: string) => {
    if (op === "onboarding-status") return { state: "unconfigured" };
    if (op === "onboarding-preview") throw new Error("No available model");
    if (op === "scopes") return [];
    if (op === "overview") return { version: 0, revocations: 0, changes: [] };
    if (op === "published-files") return { version: 0, epoch: 0, entries: 0, paths: [], nextOffset: null };
    return undefined;
  });
  render(<dreaming.View host={{ locale: "en", pluginService: port,
    bridge: { chooseDirectory: async () => "/work/project" } } as unknown as HostContext} />);
  fireEvent.click(await screen.findByRole("button", { name: "Choose workspace" }));
  expect(await screen.findByText(/No access was granted/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Authorize and start" })).toBeNull();
  expect(port.mock.calls.some(([op]) => op === "onboarding-start")).toBe(false);
});

it("prioritizes pending projects and opens the matching review directly", async () => {
  const port = vi.fn(async (op: string, args?: unknown) => {
    if (op === "scopes") return [{ id: "one", path: "/work/one" }, { id: "two", path: "/work/two" }];
    if (op === "onboarding-status") return { state: "projects", enabled: true, modelLabel: "My model", projects: [
      { id: "one", path: "/work/one", state: "done", entries: 2 },
      { id: "two", path: "/work/two", state: "review", entries: 4 },
    ] };
    if (op === "overview") return { version: 0, changes: [], revocations: 0 };
    if (op === "published-files") return { version: 0, epoch: 0, entries: 0, paths: [], nextOffset: null };
    if (op === "review") return { status: { pending_candidate_id: "c1", last_decision: "candidate_pending" },
      candidate: { candidate_id: "c1", candidate_digest: "test", base_version: 0, revocation_epoch: 0, changes: [
        { type: "add", entry: { key: "network", entry_id: "note1", value: "Use loopback." } },
      ] } };
    if (op === "history") return [{ finished: 1770000000000, outcome: "candidate" }];
    return [];
  });
  render(<dreaming.View host={{ locale: "en", pluginService: port } as HostContext} />);
  const region = await screen.findByRole("region", { name: "Memory reflection" });
  const rows = within(region).getAllByRole("button");
  expect(rows[0].textContent).toContain("Needs review");
  fireEvent.click(rows[0]);
  await screen.findByText("Use loopback.");
  expect(port).toHaveBeenCalledWith("review", { scopeId: "two" });
  expect(screen.queryByText("candidate_pending")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Approve and publish" }));
  expect(port).toHaveBeenCalledWith("approve", { scopeId: "two", candidate_id: "c1", candidate_digest: "test", base_version: 0, revocation_epoch: 0 });
  await screen.findByRole("status");
});

it("keeps rules out of the way until requested and preserves their identity across edits", async () => {
  let note: { key: string; value: string } | undefined;
  const port = vi.fn(async (op: string, data?: unknown) => {
    if (op === "overview") return { version: 0, changes: [], revocations: 0 };
    if (op === "onboarding-status") return { state: "projects", projects: [] };
    if (op === "published-files") return { version: 0, epoch: 0, entries: 0, paths: [], nextOffset: null };
    if (op === "set-rule") note = data as typeof note;
    if (op === "revoke-entry") note = undefined;
    if (op === "list" && note) return [{ ...note, author_kind: "user", entry_id: "id1" }];
    return [];
  });
  render(<dreaming.View host={{ locale: "en", pluginService: port } as HostContext} />);
  fireEvent.click(await screen.findByRole("button", { name: "Manage memories" }));
  await screen.findByText("No saved memories yet");
  expect(screen.queryByRole("textbox", { name: "New rule" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
  fireEvent.change(screen.getByRole("textbox", { name: "New rule" }), { target: { value: "Use UTC" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Use UTC", { selector: "p" });
  const original = note?.key;
  expect(original).toMatch(/^rule\./);
  fireEvent.change(screen.getByRole("textbox", { name: "Search memory" }), { target: { value: "unrelated" } });
  await screen.findByText("No matching memories");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit rule" }), { target: { value: "Use local time" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Use local time", { selector: "p" });
  expect(note?.key).toBe(original);
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(note).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));
  await screen.findByText("No saved memories yet");
});
