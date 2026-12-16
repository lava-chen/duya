/** @vitest-environment jsdom */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProcessJobSnapshot, SessionProcessJobs } from "@duya/plugin/session";
import { fixtureSessionHub, fixtureSessionStore } from "../../testing";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiShellHost } from "../../workbench/runtime/activation";

afterEach(cleanup);

it("projects an active session's durable results into an independent inbox", () => {
  const projection = createInitialProjection("active", null);
  projection.entries = [
    { actor_id: "active", entry_id: "one", entry_seq: 1, parent_id: null, kind: "coding.inbox.item", created_at_ms: 1,
      data: { kind: "coding.inbox.item", id: "job1", label: "Compiled workspace", source: "bash", status: "succeeded", detail: "Build complete", atMs: 1 } },
    { actor_id: "another", entry_id: "two", entry_seq: 2, parent_id: null, kind: "coding.inbox.item", created_at_ms: 2,
      data: { kind: "coding.inbox.item", id: "job2", label: "Other actor result", source: "subagent", status: "failed", atMs: 2 } },
  ];
  const view = render(<UiShellHost activated={activateUi({})} projection={projection} />);
  expect(screen.queryByText("Compiled workspace")).toBeNull();
  const button = screen.getByRole("button", { name: "Background tasks", exact: true, expanded: false });
  expect(button.parentElement?.textContent).toContain("1");
  fireEvent.click(button);
  const inbox = screen.getByRole("region", { name: "Background tasks" });
  expect(within(inbox).getByText("Compiled workspace")).toBeTruthy();
  expect(within(inbox).getByText("Succeeded")).toBeTruthy();
  expect(within(inbox).queryByText("Other actor result")).toBeNull();
  expect(within(inbox).getByText("Build complete").closest("details")?.open).toBe(false);
  fireEvent.click(within(inbox).getByText("Compiled workspace"));
  expect(within(inbox).getByText("Build complete").closest("details")?.open).toBe(true);
  view.rerender(<UiShellHost activated={activateUi({})} projection={createInitialProjection("new", null)} />);
  expect(screen.getByText("No background tasks yet.")).toBeTruthy();
});

it("moves a running task into Finished and retains its command", () => {
  const started = createInitialProjection("active", null);
  const viewEntry = (status: "running" | "succeeded", seq: number) => ({
    actor_id: "active", entry_id: String(seq), entry_seq: seq, parent_id: null, kind: "coding.inbox.item", created_at_ms: seq,
    data: { kind: "coding.inbox.item", id: "job", label: "Build", source: "bash", status, atMs: seq,
      ...(status === "running" ? { command: "npm run build" } : { durationMs: 2400, detail: "Complete" }) },
  });
  started.entries = [viewEntry("running", 1)];
  const activated = activateUi({});
  const view = render(<UiShellHost activated={activated} projection={started} />);
  fireEvent.click(screen.getByRole("button", { name: "Background tasks", exact: true, expanded: false }));
  expect(screen.getByRole("heading", { name: "Running 1" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Finished 1" })).toBeNull();
  view.rerender(<UiShellHost activated={activated} projection={{ ...started, entries: [...started.entries, viewEntry("succeeded", 2)] }} />);
  expect(screen.getByRole("heading", { name: "Finished 1" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Running 1" })).toBeNull();
  const row = screen.getByText("npm run build", { selector: "summary span" });
  expect(screen.getByText("2s")).toBeTruthy();
  fireEvent.click(row);
  expect(screen.getByText("npm run build", { selector: "pre" }).closest("details")?.open).toBe(true);
  expect(screen.getByText("Complete")).toBeTruthy();
});

function setupProcessJob(jobs: SessionProcessJobs, detached = false) {
  const hub = fixtureSessionHub(actorId => {
    const store = fixtureSessionStore(actorId, null);
    if (actorId === "active") store.getSnapshot().entries.push({
      actor_id: actorId, entry_id: "job", entry_seq: 1, parent_id: null, kind: "coding.inbox.item", created_at_ms: 1,
      data: { kind: "coding.inbox.item", id: "bash:run-build", jobId: "run-build", source: "bash",
        label: "Build", command: "npm run build", status: "running", detached, atMs: 1 },
    });
    return { actorId, store, processJobs: jobs };
  });
  return { hub, render: async () => {
    await hub.openOrFocus("active");
    return render(<UiShellHost activated={activateUi({})} hub={hub} />);
  } };
}

const snapshot = (options: Partial<ProcessJobSnapshot> = {}): ProcessJobSnapshot => ({
  status: "running", detached: false, next_seq: 0, chunks: [], ...options,
});

function openBuildTask() {
  fireEvent.click(screen.getByRole("button", { name: "Background tasks", exact: true, expanded: false }));
  const summaryLabel = screen.getByText("npm run build", { selector: "summary span" });
  fireEvent.click(summaryLabel);
  return summaryLabel;
}

it("reads incremental stdout and stderr and only stops after Kernel acknowledgement", async () => {
  const read = vi.fn()
    .mockResolvedValueOnce(snapshot({ next_seq: 1, chunks: [{ seq: 1, stream: "stdout", text: "Compiling\n" }] }))
    .mockResolvedValueOnce(snapshot({ next_seq: 2, chunks: [{ seq: 1, stream: "stdout", text: "Compiling\n" }, { seq: 2, stream: "stderr", text: "Warning" }] }))
    .mockResolvedValue(snapshot({ status: "cancelled", next_seq: 2 }));
  let accept: () => void = () => {};
  const cancel = vi.fn(() => new Promise<void>(resolve => { accept = resolve; }));
  const { render } = setupProcessJob({ read, cancel, detach: vi.fn() });
  await render();
  openBuildTask();
  await screen.findByText("Compiling", { selector: "pre" });
  await screen.findByText("Compiling Warning", { selector: "pre" }, { timeout: 1800 });
  expect(read.mock.calls.slice(0, 2)).toEqual([["run-build", undefined], ["run-build", 1]]);
  fireEvent.click(screen.getByRole("button", { name: "Stop", exact: true }));
  await waitFor(() => expect(cancel).toHaveBeenCalledWith("run-build"));
  expect(screen.getByText("Waiting for Kernel confirmation…")).toBeTruthy();
  expect(screen.queryByText("Stopped")).toBeNull();
  await act(async () => accept());
  expect(await screen.findByText("Stopped")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Stop", exact: true })).toBeNull();
});

it("stops reads on collapse, reports failed cancellation, and detaches only the active foreground job", async () => {
  let detached = false;
  const read = vi.fn(async () => snapshot({ detached }));
  const cancel = vi.fn().mockRejectedValue(new Error("Kernel rejected request"));
  const detach = vi.fn(async () => { detached = true; });
  const { hub, render } = setupProcessJob({ read, cancel, detach });
  await render();
  const label = openBuildTask();
  fireEvent.click(await screen.findByRole("button", { name: "Stop", exact: true }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Kernel rejected request");
  expect(screen.getByRole("button", { name: "Send to background", exact: true })).toBeEnabled();
  fireEvent.click(label);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop", exact: true })).toBeNull());
  const count = read.mock.calls.length;
  await new Promise(resolve => setTimeout(resolve, 820));
  expect(read).toHaveBeenCalledTimes(count);

  fireEvent.keyDown(window, { ctrlKey: true, key: "b" });
  expect(await screen.findByText("Sent to background.")).toBeTruthy();
  expect(detach).toHaveBeenCalledExactlyOnceWith("run-build");
  fireEvent.keyDown(window, { ctrlKey: true, key: "b" });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(count + 2));
  expect(detach).toHaveBeenCalledTimes(1);

  await act(async () => { await hub.openOrFocus("another"); });
  fireEvent.keyDown(window, { ctrlKey: true, key: "b" });
  expect(read).toHaveBeenCalledTimes(count + 2);
});

it("keeps a task expanded through Finished and drains retained terminal pages", async () => {
  let finished = false;
  const read = vi.fn(async (_jobId: string, afterSeq?: number): Promise<ProcessJobSnapshot> => {
    if (afterSeq === undefined) return snapshot({
      next_seq: 1, chunks: [{ seq: 1, stream: "stdout", text: "First\n" }],
    });
    if (finished && afterSeq === 1) return snapshot({
      status: "succeeded", next_seq: 2, chunks: [{ seq: 2, stream: "stderr", text: "Second\n" }],
    });
    if (finished && afterSeq === 2) return snapshot({
      status: "succeeded", next_seq: 3, chunks: [{ seq: 3, stream: "stdout", text: "Third" }],
    });
    return snapshot({ status: finished ? "succeeded" : "running", next_seq: afterSeq });
  });
  const { hub, render } = setupProcessJob({ read, cancel: vi.fn(), detach: vi.fn() });
  const view = await render();
  const label = openBuildTask();
  const pre = await screen.findByText("First", { selector: "pre" });
  const initial = hub.getSnapshot().activeProjection!;
  finished = true;
  view.rerender(<UiShellHost activated={activateUi({})} hub={hub} projection={{
    ...initial, entries: [...initial.entries, {
      ...initial.entries[0]!, entry_id: "finished", entry_seq: 2,
      data: { kind: "coding.inbox.item", id: "bash:run-build", label: "Build", source: "bash",
        status: "succeeded", atMs: 2, detail: "Historic summary (should not replace log)" },
    }],
  }} />);
  expect(screen.getByRole("heading", { name: "Finished 1" })).toBeTruthy();
  expect(label.closest("details")?.open).toBe(true);
  expect(await screen.findByText("First Second Third", { selector: "pre" }, { timeout: 1800 })).toBe(pre);
  expect(screen.queryByText("Historic summary (should not replace log)")).toBeNull();
});

it("opens running and finished child transcripts from Background tasks and returns to the parent", async () => {
  const protocol = "duya.coding/v1";
  const traits = ["duya.conversation/v1"];
  const makeSession = (actorId: string) => {
    const store = fixtureSessionStore(actorId, protocol, actorId === "finished" ? "TERMINATED" : "ACTIVE", traits);
    const state = store.getSnapshot();
    if (actorId === "parent") {
      state.actorTree = { nodes: {
        parent: { children: ["running", "finished"] },
        running: { actor: { status: "ACTIVE", metadata: { role: "explorer", mode: "reusable" } } },
        finished: { actor: { status: "TERMINATED", metadata: { role: "worker", mode: "one_shot" } } },
      } } as typeof state.actorTree;
      state.entries = [{
        actor_id: actorId, entry_id: "finished-notice", entry_seq: 1, parent_id: null, kind: "coding.inbox.item", created_at_ms: 1,
        data: { kind: "coding.inbox.item", id: "subagent:finished", label: "Redundant legacy notice", source: "subagent",
          status: "succeeded", detail: "Stored result.", atMs: 1 },
      }];
    } else {
      state.entries = [{
        actor_id: actorId, entry_id: "msg", entry_seq: 1, parent_id: null, kind: "conversation.assistant_turn", created_at_ms: 1,
        data: { kind: "conversation.assistant_turn", content: [{ type: "text", text: `Transcript from ${actorId}` }] },
      }];
    }
    return { actorId, store };
  };
  const hub = fixtureSessionHub(makeSession);
  const close = vi.fn(async () => {});
  const readSession = vi.fn(async (actorId: string) => ({ store: makeSession(actorId).store, close }));
  await hub.openOrFocus("parent");
  render(<UiShellHost activated={activateUi({})} hub={hub} readSession={readSession} />);
  const tasksButton = screen.getByRole("button", { name: "Background tasks", exact: true, expanded: false });
  expect(tasksButton.parentElement?.textContent).toBe("2");
  fireEvent.click(tasksButton);
  const inbox = () => within(screen.getByRole("region", { name: "Background tasks", exact: true }));
  expect(inbox().getByRole("heading", { name: "Running 1" })).toBeTruthy();
  expect(inbox().getByRole("heading", { name: "Finished 1" })).toBeTruthy();
  expect(inbox().getByText("Stored result.", { selector: "summary span" })).toBeTruthy();
  expect(inbox().queryByText("Redundant legacy notice")).toBeNull();
  for (const [role, id] of [["explorer", "running"], ["worker", "finished"]]) {
    fireEvent.click(inbox().getByRole("button", { name: `Open ${role} child session` }));
    expect(await screen.findByText(`Transcript from ${id}`)).toBeTruthy();
    expect(hub.getSnapshot().activeActorId).toBe("parent");
    expect(within(screen.getByRole("region", { name: "Subagent transcript" })).getByText(`Transcript from ${id}`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to background tasks", exact: true }));
    expect(close).toHaveBeenCalled();
    expect(readSession).toHaveBeenLastCalledWith(id);
  }
});

it("opens the exact detached job from Session Tail rather than another job", () => {
  const projection = createInitialProjection("active", "duya.coding/v1");
  projection.entries = ["Build docs", "Train model"].map((label, seq) => ({
    actor_id: "active", entry_id: String(seq), entry_seq: seq + 1, parent_id: null, kind: "coding.inbox.item", created_at_ms: seq,
    data: { kind: "coding.inbox.item", id: "bash:" + seq, label, source: "bash", status: "succeeded", detail: label + " result", atMs: seq, detached: true },
  }));
  render(<UiShellHost activated={activateUi({})} projection={projection} sidebarHost={{
    mount: document.createElement("div"), titleActionsMount: document.createElement("div"), reportNavigation() {},
  }} />);
  fireEvent.click(screen.getByRole("button", { name: "Show workspace rail" }));
  const rail = screen.getByRole("complementary", { name: "Session Rail" });
  fireEvent.click(within(rail).getByRole("button", { name: /Train model/ }));
  const inbox = screen.getByRole("region", { name: "Background tasks" });
  expect(within(inbox).getByText("Train model result").closest("details")?.open).toBe(true);
  expect(within(inbox).getByText("Build docs result").closest("details")?.open).toBe(false);
});

it("opens the selected child in the existing transcript viewer without replacing the parent conversation", async () => {
  const protocol = "duya.coding/v1";
  const root = fixtureSessionStore("root", protocol, "ACTIVE", []);
  const projection = root.getSnapshot();
  projection.actorTree = { nodes: {
    root: { children: ["worker"] },
    worker: { actor: { status: "ACTIVE", metadata: { role: "worker", mode: "one_shot", title: "Check figures" } } },
  } } as typeof projection.actorTree;
  const hub = fixtureSessionHub((actorId: string) => ({ actorId, store: root }));
  await hub.openOrFocus("root");
  const readSession = vi.fn(async () => ({
    store: fixtureSessionStore("worker", protocol, "ACTIVE", []), close: vi.fn(async () => {}),
  }));
  render(<UiShellHost activated={activateUi({})} hub={hub} readSession={readSession} sidebarHost={{
    mount: document.createElement("div"), titleActionsMount: document.createElement("div"), reportNavigation() {},
  }} />);
  fireEvent.click(screen.getByRole("button", { name: "Show workspace rail" }));
  fireEvent.click(within(screen.getByRole("complementary", { name: "Session Rail" })).getByRole("button", { name: /Check figures/ }));
  expect(await screen.findByRole("region", { name: "Subagent transcript" })).toBeTruthy();
  expect(readSession).toHaveBeenCalledWith("worker");
  expect(hub.getSnapshot().activeActorId).toBe("root");
});
