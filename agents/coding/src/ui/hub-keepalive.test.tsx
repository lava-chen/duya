/** @vitest-environment jsdom */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HostContext } from "@duya/ui";
import type { SessionSummary } from "@duya/plugin/session";
import { codingUi } from "./index";
import { fixtureSessionHub, fixtureSessionStore } from "./testing";
import { createInitialProjection, type SessionProjection } from "../presentation/projection";
import { SessionRail } from "./workbench/session-rail";
import { SessionBranchContext, SessionBranchProvider } from "./workbench/runtime/session-branch";
import { CODING_PROTOCOL_ID, CONVERSATION_TRAIT_ID } from "../protocol";

if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

function makeSummary(actorId: string, title = actorId): SessionSummary {
  return {
    actorId,
    protocol: "duya.coding/v1",
    traits: [],
    status: "ACTIVE",
    title,
    workspace: "/workspace/project",
    cpSeq: 1,
    parentActorId: null,
    forkedFromActorId: null,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function makeHostSessions(summaries: SessionSummary[]) {
  const dispose = vi.fn(async () => {});
  const refreshSummaries = vi.fn(async () => summaries);
  const openOrFocus = vi.fn();
  const createHub = vi.fn(() => {
    const base = fixtureSessionHub(
      actorId => ({ actorId, store: fixtureSessionStore(actorId, "duya.coding/v1") }),
      summaries,
    );
    return {
      ...base,
      dispose,
      refreshSummaries: async () => {
        await refreshSummaries();
        return base.refreshSummaries();
      },
      openOrFocus: async (actorId: string) => {
        openOrFocus(actorId);
        return base.openOrFocus(actorId);
      },
    };
  });
  const sessions = {
    withPresentation: () => ({ createSession: vi.fn(), openSession: vi.fn() }),
    createHub,
    hasCapability: async () => false,
  } as unknown as HostContext["sessions"];
  return { sessions, createHub, dispose, refreshSummaries, openOrFocus };
}

it("reuses the retained SessionHub across CodingView unmount and remount for the same host.sessions", async () => {
  const first = makeSummary("s1", "First session");
  const second = makeSummary("s2", "Second session");
  const mock = makeHostSessions([first, second]);
  const sidebarMount = document.createElement("div");
  document.body.appendChild(sidebarMount);
  const makeHost = (initialSessionId?: string): HostContext => ({
    canCreateLocalSessions: true,
    theme: "dark",
    locale: "en",
    notify: vi.fn(),
    bridge: {},
    sessions: mock.sessions,
    ...(initialSessionId ? { sidebar: { mount: sidebarMount, initialSessionId, setTitle: () => {}, setActions: () => {} } } : {}),
  }) as unknown as HostContext;

  const View = codingUi.View;
  const { unmount } = render(<View host={makeHost()} />);
  await waitFor(() => expect(mock.createHub).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mock.openOrFocus).toHaveBeenCalledWith("s1"));
  expect(mock.refreshSummaries).toHaveBeenCalledTimes(1);

  unmount();
  expect(mock.dispose).not.toHaveBeenCalled();

  render(<View host={makeHost()} />);
  expect(mock.createHub).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(mock.refreshSummaries).toHaveBeenCalledTimes(2));
  expect(mock.dispose).not.toHaveBeenCalled();

  cleanup();
  render(<View host={makeHost("s2")} />);
  expect(mock.createHub).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(mock.openOrFocus).toHaveBeenCalledWith("s2"));
  expect(mock.dispose).not.toHaveBeenCalled();
  sidebarMount.remove();
});

it("disposes the retained SessionHub and creates a fresh one on manual refresh or new host.sessions", async () => {
  const summary = makeSummary("s1", "First session");
  const mockA = makeHostSessions([summary]);
  const hostA = {
    canCreateLocalSessions: true,
    theme: "dark",
    locale: "en",
    notify: vi.fn(),
    bridge: {},
    sessions: mockA.sessions,
  } as unknown as HostContext;

  const View = codingUi.View;
  const { unmount } = render(<View host={hostA} />);
  await waitFor(() => expect(mockA.createHub).toHaveBeenCalledTimes(1));

  fireEvent.click(await screen.findByRole("button", { name: "More actions" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh" }));
  await waitFor(() => expect(mockA.dispose).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mockA.createHub).toHaveBeenCalledTimes(2));

  unmount();
  const mockB = makeHostSessions([summary]);
  const hostB = { ...hostA, sessions: mockB.sessions } as HostContext;
  render(<View host={hostB} />);
  await waitFor(() => expect(mockB.createHub).toHaveBeenCalledTimes(1));
  expect(mockA.dispose).toHaveBeenCalledTimes(1);
});

it("skips SessionRail re-renders when only ephemeralByCallId changes", () => {
  const base = createInitialProjection("act_rail_memo", CODING_PROTOCOL_ID, "ACTIVE", [CONVERSATION_TRAIT_ID]);
  base.turnStatus = "streaming";
  const spy = vi.fn();
  const Observed = (props: React.ComponentProps<typeof SessionRail>) => {
    spy();
    return <SessionRail {...props} />;
  };
  const { rerender } = render(<Observed projection={base} workspace="/fixture" branch="main" locale="en" />);
  const stream1: SessionProjection = {
    ...base,
    ephemeralByCallId: {
      call1: { callId: "call1", kind: "model", text: "Hello", thinking: "", toolCalls: {} },
    },
  };
  const stream2: SessionProjection = {
    ...base,
    ephemeralByCallId: {
      call1: { callId: "call1", kind: "model", text: "Hello world", thinking: "", toolCalls: {} },
    },
  };
  // Verify the memo comparator directly: durable fields unchanged -> props are equal.
  const areEqual = (SessionRail as unknown as { compare?: (a: unknown, b: unknown) => boolean }).compare;
  expect(typeof areEqual).toBe("function");
  expect(areEqual!({ projection: base, workspace: "/fixture", branch: "main", locale: "en" }, { projection: stream1, workspace: "/fixture", branch: "main", locale: "en" })).toBe(true);
  expect(areEqual!({ projection: stream1, workspace: "/fixture", branch: "main", locale: "en" }, { projection: stream2, workspace: "/fixture", branch: "main", locale: "en" })).toBe(true);
  const durableUpdate: SessionProjection = { ...stream2, entries: [] };
  expect(areEqual!({ projection: stream2, workspace: "/fixture", branch: "main", locale: "en" }, { projection: durableUpdate, workspace: "/fixture", branch: "main", locale: "en" })).toBe(false);
  rerender(<Observed projection={stream1} workspace="/fixture" branch="main" locale="en" />);
  expect(spy).toHaveBeenCalledTimes(2);
});

it("avoids per-delta localStorage reads and keeps SessionBranchContext stable during streaming", () => {
  const actorId = "act_branch_memo";
  localStorage.setItem("duya.coding.message-pins:" + actorId, JSON.stringify(["reply-1"]));
  const getItem = vi.spyOn(Storage.prototype, "getItem");

  const values: unknown[] = [];
  const Consumer = () => {
    values.push(React.useContext(SessionBranchContext));
    return null;
  };
  const base: SessionProjection = {
    ...createInitialProjection(actorId, CODING_PROTOCOL_ID, "ACTIVE", [CONVERSATION_TRAIT_ID]),
    turnStatus: "streaming",
    running: true,
    entries: [{
      actor_id: actorId,
      entry_id: "u1",
      parent_id: null,
      entry_seq: 1,
      created_at_ms: 0,
      kind: "conversation.user_msg",
      data: { kind: "conversation.user_msg", content: [{ type: "text", text: "Hi" }], channelSeq: 1 },
    }],
  };
  const handle = { actorId, store: { getSnapshot: () => base, subscribe: () => () => {} } } as unknown as Parameters<typeof SessionBranchProvider>[0]["activeHandle"];

  const { rerender } = render(
    <SessionBranchProvider activeHandle={handle} projection={base} zh={false}>
      <Consumer />
    </SessionBranchProvider>,
  );
  const initialReads = getItem.mock.calls.filter(([k]) => k === "duya.coding.message-pins:" + actorId).length;
  expect(initialReads).toBe(1);

  act(() => {
    rerender(
      <SessionBranchProvider
        activeHandle={handle}
        projection={{
          ...base,
          ephemeralByCallId: { c1: { callId: "c1", kind: "model", text: "delta 1", thinking: "", toolCalls: {} } },
        }}
        zh={false}
      >
        <Consumer />
      </SessionBranchProvider>,
    );
    rerender(
      <SessionBranchProvider
        activeHandle={handle}
        projection={{
          ...base,
          ephemeralByCallId: { c1: { callId: "c1", kind: "model", text: "delta 2", thinking: "", toolCalls: {} } },
        }}
        zh={false}
      >
        <Consumer />
      </SessionBranchProvider>,
    );
  });

  const finalReads = getItem.mock.calls.filter(([k]) => k === "duya.coding.message-pins:" + actorId).length;
  expect(finalReads).toBe(1);
  expect(values.length).toBeGreaterThanOrEqual(2);
  expect(values[0]).toBe(values[values.length - 1]);
});
