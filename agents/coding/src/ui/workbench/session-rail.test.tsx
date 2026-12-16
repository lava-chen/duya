/** @vitest-environment jsdom */
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { HostContext } from "@duya/ui";
import { createInitialProjection } from "../../presentation/projection.js";
import { SessionGitProvider, SessionPullBadge } from "./session-git";
import { SessionRail } from "./session-rail";

afterEach(() => { cleanup(); localStorage.clear(); });
const actorId = "act_00000000000000000000000000";

it("renders only populated sections and shares PR status with the sidebar", async () => {
  const openExternal = vi.fn(async () => {});
  const host = { bridge: { openExternal }, pluginService: async () => ({
    git: true, branch: "feature/one", count: 2, truncated: false, added: 9, removed: 3, prStatus: "loaded",
    pulls: [{ repo: "example/fixture", number: 42, title: "Synthetic PR", state: "merged", url: "https://github.com/example/fixture/pull/42" }],
  }) } as unknown as HostContext;
  const projection = createInitialProjection(actorId, "duya.coding/v1");
  const view = () => <SessionGitProvider host={host}>
    <SessionRail projection={projection} workspace="/fixture" branch={null} locale="en" />
    <SessionPullBadge id={actorId} zh={false} />
  </SessionGitProvider>;
  const { container, unmount } = render(view());
  await screen.findByText("2 files");
  const sections = [...container.querySelectorAll("details[data-session-tail-section]")] as HTMLDetailsElement[];
  expect(sections.map(section => section.dataset.sessionTailSection)).toEqual(["environment", "changes"]);
  await screen.findByRole("button", { name: "Related pull requests: 1" });
  fireEvent.click(screen.getByRole("button", { name: "Related pull requests: 1" }));
  expect(openExternal).toHaveBeenCalledWith("https://github.com/example/fixture/pull/42");
  expect(sections[1]!.open).toBe(false);
  sections[1]!.open = true;
  await waitFor(() => expect(JSON.parse(localStorage.getItem("duya.coding.session-tail.v1") ?? "{}").changes).toBe(true));
  sections[1]!.open = false;
  await waitFor(() => expect(JSON.parse(localStorage.getItem("duya.coding.session-tail.v1") ?? "{}").changes).toBe(false));
  expect(sections[0]!.open).toBe(true);
  unmount();
  const reopened = render(view());
  expect(reopened.container.querySelector('details[data-session-tail-section="changes"]')?.hasAttribute("open")).toBe(false);
  expect(screen.getByRole("button", { name: "Related pull requests: 1" })).toBeTruthy();
});

it.each([false, true])("omits Git without changes or PRs (is repository: %s) and reveals real outputs", async git => {
  const pluginService = vi.fn(async () => ({ git, branch: git ? "main" : null, count: 0, added: 0, removed: 0 }));
  const host = { bridge: {}, pluginService } as unknown as HostContext;
  const projection = createInitialProjection(actorId, "duya.coding/v1");
  const openFile = vi.fn();
  const view = (entries: typeof projection.entries) => <SessionGitProvider host={host}>
    <SessionRail projection={{ ...projection, entries }} workspace="/fixture" branch={null} locale="en" openFile={openFile} />
  </SessionGitProvider>;
  const { rerender, container } = render(view([]));
  await waitFor(() => expect(pluginService).toHaveBeenCalled());
  expect(screen.queryByText("Changes")).toBeNull();
  expect(screen.queryByText("Outputs")).toBeNull();
  rerender(view([
    { entry_id: "f", kind: "artifacts.item", data: { kind: "artifacts.item", artifactId: "file:reports/r.md", artifactKind: "file", path: "reports/r.md" } },
  ] as typeof projection.entries));
  const outputs = container.querySelector<HTMLDetailsElement>('details[data-session-tail-section="outputs"]')!;
  expect(outputs).toBeTruthy();
  outputs.open = true;
  fireEvent.click(await screen.findByRole("button", { name: "reports/r.md" }));
  expect(openFile).toHaveBeenCalledWith("reports/r.md");
});

it("shows a related PR in a clean repository without displaying a zero-change row", async () => {
  const host = { bridge: {}, pluginService: async () => ({
    git: true, count: 0, branch: "main", added: 0, removed: 0, prStatus: "loaded",
    pulls: [{ repo: "example/fixture", number: 42, title: "Finished PR", state: "merged", url: "https://github.com/example/fixture/pull/42" }],
  }) } as unknown as HostContext;
  render(<SessionGitProvider host={host}>
    <SessionRail projection={createInitialProjection(actorId, "duya.coding/v1")} workspace="/fixture" branch={null} locale="en" />
  </SessionGitProvider>);
  await screen.findByText("1 pull request");
  (document.querySelector('details[data-session-tail-section="changes"]') as HTMLDetailsElement).open = true;
  await screen.findByText("Finished PR");
  expect(screen.queryByText("0 files")).toBeNull();
});

it("only lists actionable requests and separates child Agents from owned detached jobs", async () => {
  const projection = createInitialProjection(actorId, "duya.coding/v1", "ACTIVE");
  projection.pendingTraps = [
    { trap_id: "open", actor_id: actorId, kind: "permission_approval", status: "OPEN" },
    { trap_id: "old", actor_id: actorId, kind: "permission_approval", status: "RESOLVED" },
  ] as typeof projection.pendingTraps;
  const question = { id: "q" } as NonNullable<typeof projection.pendingInteraction>;
  projection.pendingInteraction = question;
  projection.backgroundInteraction = question;
  projection.actorTree = { nodes: {
    [actorId]: { children: ["child"] },
    child: { actor: { status: "ACTIVE", metadata: { role: "worker", mode: "one_shot", title: "Read tests" } } },
  } } as typeof projection.actorTree;
  const job = (id: string, owner: string, detached: boolean, source = "bash") =>
    ({ entry_id: id, actor_id: owner, kind: "coding.inbox.item", data: {
      kind: "coding.inbox.item", id, atMs: 1, label: id, source, status: "running", jobId: id, detached,
    } });
  projection.entries = [job("Training", actorId, true), job("Foreground", actorId, false),
    job("Other session", "unrelated", true), job("Legacy child receipt", actorId, true, "subagent")] as typeof projection.entries;
  const focusPending = vi.fn();
  const openChild = vi.fn();
  const openJob = vi.fn();
  const { rerender } = render(<SessionRail projection={projection} branch={null} locale="en"
    focusPending={focusPending} openChild={openChild} openJob={openJob} />);
  fireEvent.click(screen.getByRole("button", { name: /Tool approval/ }));
  fireEvent.click(screen.getByRole("button", { name: /Agent question/ }));
  fireEvent.click(screen.getByRole("button", { name: /Read tests/ }));
  fireEvent.click(screen.getByRole("button", { name: /Training/ }));
  expect(focusPending.mock.calls).toEqual([["approval:open"], ["question:q"]]);
  expect(openChild).toHaveBeenCalledWith("child");
  expect(openJob).toHaveBeenCalledWith("Training");
  expect(screen.queryByText("Foreground")).toBeNull();
  expect(screen.queryByText("Other session")).toBeNull();
  expect(screen.queryByText("Legacy child receipt")).toBeNull();

  const read = vi.fn(async () => ({ status: "running" as const, detached: true, chunks: [], next_seq: 1 }));
  const processJobSession = { actorId, processJobs: { read, cancel: vi.fn(), detach: vi.fn() } };
  rerender(<SessionRail projection={projection} branch={null} locale="en" openJob={openJob} processJobSession={processJobSession} />);
  expect(await screen.findByRole("button", { name: /Foreground/ })).toBeTruthy();
  expect(read).toHaveBeenCalledWith("Foreground", Number.MAX_SAFE_INTEGER);
  rerender(<SessionRail projection={createInitialProjection(actorId, "duya.coding/v1")} branch={null} locale="en" />);
  for (const label of ["Needs attention", "Subagents", "Background tasks"]) expect(screen.queryByText(label)).toBeNull();
});


it("shows actions when the workspace folder row is clicked", async () => {
  const openWorkspaceFiles = vi.fn();
  render(<SessionRail projection={createInitialProjection(actorId, "duya.coding/v1")}
    workspace="/projects/fixture" branch={null} locale="en" openWorkspaceFiles={openWorkspaceFiles} />);
  const trigger = screen.getByRole("button", { name: "Folder actions: fixture" });
  fireEvent.click(trigger);
  expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "Show workspace files" }));
  expect(openWorkspaceFiles).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByRole("menu", { name: "Folder actions: fixture" })).toBeNull());
});


it("keeps compact review controls separate from the Changes disclosure and copies the actual branch", async () => {
  const host = { bridge: {}, pluginService: async () => ({ git: true, branch: "main", count: 1, added: 9, removed: 2 }) } as unknown as HostContext;
  const openChanges = vi.fn();
  const writeText = vi.fn(async () => {});
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    const { container } = render(<SessionGitProvider host={host}>
      <SessionRail projection={createInitialProjection(actorId, "duya.coding/v1")} workspace="/fixture" branch="main" locale="en" openChanges={openChanges} />
    </SessionGitProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Branch actions: main" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy branch name" }));
    expect(writeText).toHaveBeenCalledWith("main");
    await screen.findByText("1 files");
    const changes = container.querySelector<HTMLDetailsElement>('details[data-session-tail-section="changes"]')!;
    changes.open = true;
    const changedFiles = await screen.findByRole("button", { name: /Review changed files/ });
    expect(changedFiles.querySelector(".lucide-file-diff")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Open changes", exact: true }));
    expect(openChanges).toHaveBeenCalledOnce();
    expect(changes.open).toBe(true);
  } finally {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});
