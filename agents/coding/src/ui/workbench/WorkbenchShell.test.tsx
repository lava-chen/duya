/**
 * @vitest-environment jsdom
 */
import { fixtureSessionHub, fixtureSessionStore } from "../testing";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SessionSummary } from "@duya/plugin/session";
import { createInitialProjection } from "../../presentation/projection";
import { buildCodingGrants } from "../../permissions";
import type { UiExtension } from "../extensions/types";
import { activateUi, UiShellHost } from "./runtime/activation";

if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

afterEach(() => {
  cleanup();
});

describe("@duya/ui extension-driven WorkbenchShell & SandboxIframeHost", () => {
  it("renders sidebar sections, opens the workspace drawer from extensions, and runs command palette", async () => {
    const customExt: UiExtension = {
      name: "ext.custom-workbench",
      register(api) {
        api.registerSidebarSection?.({
          id: "ext.custom-sidebar",
          order: 20,
          render: (ctx) => (
            <button
              type="button"
              onClick={() => ctx.openPanel("ext.git-graph", "Git Graph")}
            >
              Open Git Graph
            </button>
          ),
        });
        api.registerPanelPage?.({
          id: "ext.git-graph",
          title: "Git Graph",
          render: () => <div data-testid="git-graph-body">GRAPH_CONTENT</div>,
        });
        api.registerCommand?.({
          id: "custom-ping",
          description: "Ping command",
          run: (ctx) => {
            ctx.openPanel("ext.git-graph", "Git Graph");
          },
        });
      },
    };

    const snap = createInitialProjection("actor_main", "duya.coding/v1", "ACTIVE");
    const sessions: SessionSummary[] = [
      {
        actorId: "actor_main",
        protocol: "duya.coding/v1",
        traits: ["duya.conversation/v1"],
        status: "ACTIVE",
        title: "Main Coding",
        workspace: "/repo",
        cpSeq: 1,
        parentActorId: null,
        forkedFromActorId: null,
        createdAtMs: 100,
        updatedAtMs: 100,
      },
    ];

    const onSend = vi.fn();
    const activated = activateUi({ extraExtensions: [customExt] });

    const view = render(
      <UiShellHost
        activated={activated}
        projection={snap}
        sessions={sessions}
        onSend={onSend}
      />,
    );

    // Built-in sessions section + custom sidebar section both mount via registry.
    expect(screen.getByRole("heading", { name: "Main Coding" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Main Coding" }).getAttribute("aria-current")).toBe("true");
    expect(screen.getByText("Open Git Graph")).toBeTruthy();

    // The workspace rail starts collapsed and opens the inspector drawer on demand.
    const togglePanels = screen.getByRole("button", { name: "Toggle workspace panel" });
    const getPanels = () => screen.getByRole("complementary", { name: "Workspace panel" });
    expect(togglePanels.getAttribute("aria-expanded")).toBe("false");
    expect(within(getPanels()).getByText("repo")).toBeTruthy();
    fireEvent.click(within(getPanels()).getByRole("button", { name: "检查器" }));
    expect(togglePanels.getAttribute("aria-expanded")).toBe("true");
    expect(view.container.querySelector('[data-duya-inspector="actor_main"]')).toBeTruthy();

    // A second panel replaces the drawer content instead of stacking another card.
    fireEvent.click(screen.getByText("Open Git Graph"));
    expect(screen.getByTestId("git-graph-body").textContent).toBe("GRAPH_CONTENT");

    // Send a message from composer.
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "hello workbench" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith("hello workbench"));

    // Open command palette and filter custom command.
    fireEvent.click(screen.getByLabelText("Open command palette"));
    const filter = screen.getByLabelText("Search sessions, workspaces and commands…");
    fireEvent.change(filter, { target: { value: "custom-ping" } });
    expect(screen.getByText("/custom-ping")).toBeTruthy();
    fireEvent.click(screen.getByText("/custom-ping"));
  });


});

it("lets an extension replace the central workbench stage", () => {
  const replacement: UiExtension = {
    name: "example.stage",
    register(api) {
      api.registerWorkbenchStage?.({
        id: "example.stage",
        priority: 10,
        render: ({ projection }) => <div>Custom stage: {projection?.actorId}</div>,
      });
    },
  };
  const activated = activateUi({ extraExtensions: [replacement] });
  render(<UiShellHost activated={activated} projection={createInitialProjection("actor_custom", null)} onSend={vi.fn()} />);
  expect(screen.getByText("Custom stage: actor_custom")).toBeTruthy();
  expect(screen.queryByLabelText("Message input")).toBeNull();
});

it("sends a conversation trait message through the session hub", async () => {
  const send = vi.fn(async () => ({ seq: 1, actor_woken: true }));
  const hub = fixtureSessionHub(actorId => ({ actorId, store: fixtureSessionStore(actorId, "test", "ACTIVE", ["duya.conversation/v1"]), send }));
  await hub.openOrFocus("actor");
  const view = render(<UiShellHost activated={activateUi({})} hub={hub} />);
  fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "hello" } });
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith({ kind: "user_msg", content: [{ type: "text", text: "hello" }] }));
  view.unmount(); await hub.dispose();
});

it("sends a steer payload while a parked turn waits for actors", async () => {
  const store = fixtureSessionStore("actor", "test", "PARKED", ["duya.conversation/v1"]);
  store.getSnapshot().running = true;
  store.getSnapshot().turnStatus = "waiting_for_actors";
  store.getSnapshot().turnId = "t1";
  const steer = vi.fn(async () => ({ seq: 1, actor_woken: true }));
  const hub = fixtureSessionHub(actorId => ({ actorId, store, steer, send: vi.fn() }));
  await hub.openOrFocus("actor");
  const view = render(<UiShellHost activated={activateUi({})} hub={hub} />);
  fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "adjust" } });
  fireEvent.click(screen.getByRole("button", { name: "Steer", exact: true }));
  await vi.waitFor(() => expect(steer).toHaveBeenCalledWith({ kind: "steer", expectedTurnId: "t1", content: [{ type: "text", text: "adjust" }] }));
  view.unmount(); await hub.dispose();
});

it("sends the published effort command and shows only the confirmed agent result", async () => {
  const store = fixtureSessionStore("actor", "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]);
  const snapshot = store.getSnapshot();
  snapshot.entries.push({
    actor_id: "actor", entry_id: "commands", parent_id: null, entry_seq: 1, created_at_ms: 0, kind: "common.commands",
    data: { commands: [{
      name: "effort", description: "Set reasoning effort", argument: "[default|high]",
      choices: [{ value: "default", description: "Use the default" }, { value: "high", description: "Use high effort" }],
    }] },
  });
  const send = vi.fn(async () => ({ seq: 2, actor_woken: true }));
  const hub = fixtureSessionHub(actorId => ({ actorId, store, send }));
  await hub.openOrFocus("actor");
  const view = render(<UiShellHost activated={activateUi({})} hub={hub} />);
  const openEffort = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Model", exact: true }));
    const effort = await screen.findByRole("menuitem", { name: /Thinking level/ });
    fireEvent.keyDown(effort, { key: "ArrowRight" });
  };
  await openEffort();
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "High", exact: true }));
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: "agent_command", command: "effort", argument: "high" });

  await openEffort();
  expect((await screen.findByRole("menuitemcheckbox", { name: "Model default", exact: true })).getAttribute("aria-checked")).toBe("true");
  view.unmount();

  snapshot.entries.push({
    actor_id: "actor", entry_id: "confirmed", parent_id: "commands", entry_seq: 2, created_at_ms: 0, kind: "common.command_result",
    data: { command: "effort", ok: true, text: "Reasoning effort: high." },
  });
  const restored = render(<UiShellHost activated={activateUi({})} hub={hub} />);
  await openEffort();
  expect((await screen.findByRole("menuitemcheckbox", { name: "High", exact: true })).getAttribute("aria-checked")).toBe("true");
  restored.unmount();
  await hub.dispose();
});

it("uses persisted summary titles before opening sessions and across navigation", () => {
  const summaries: SessionSummary[] = ["a", "b", "empty"].map(actorId => ({
    actorId, protocol: "duya.coding/v1", traits: ["duya.conversation/v1"], status: "ACTIVE",
    title: actorId === "a" ? "Inspect the renderer" : actorId === "b" ? "Explain the SDK" : null,
    workspace: "/repo", cpSeq: 0, parentActorId: null, forkedFromActorId: null, createdAtMs: 99, updatedAtMs: 100,
  }));
  function conversation(actorId: string, text?: string) {
    const projection = createInitialProjection(actorId, "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]);
    if (text) projection.entries = [{
      entry_id: actorId, entry_seq: 1, actor_id: actorId, parent_id: null, created_at_ms: 1,
      kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [{ type: "text", text }] },
    }];
    return projection;
  }
  const activated = activateUi({});
  const select = vi.fn();
  const at = (projection: ReturnType<typeof conversation> | null, sessions = summaries) =>
    <UiShellHost activated={activated} projection={projection} sessions={sessions} onSelectSession={select} />;
  const view = render(at(null));
  const assertTitle = (name: string) => expect(screen.getByRole("button", { name, exact: true })).toBeTruthy();
  assertTitle("Inspect the renderer");
  assertTitle("Explain the SDK");
  view.rerender(at(conversation("a", "Ignore this transcript fallback")));
  assertTitle("Inspect the renderer");
  view.rerender(at(conversation("b")));
  assertTitle("Inspect the renderer");
  assertTitle("Explain the SDK");
  assertTitle("New session");
  view.rerender(at(conversation("a")));
  assertTitle("Inspect the renderer");
  assertTitle("Explain the SDK");
  view.rerender(at(conversation("b"), summaries.map(row => row.actorId === "a" ? { ...row, title: "Renamed session" } : row)));
  assertTitle("Renamed session");
  fireEvent.click(screen.getByRole("button", { name: "Open command palette" }));
  expect(screen.getByText("Explain the SDK", { selector: "[role=option] *" })).toBeTruthy();
});

it("only renders one permission control when switching sessions and composer layouts", async () => {
  const stores = new Map(["a", "b", "c"].map(actorId => [
    actorId, fixtureSessionStore(actorId, "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]),
  ]));
  for (const actorId of ["a", "b"]) {
    stores.get(actorId)!.getSnapshot().entries = [{
      entry_id: actorId, entry_seq: 1, actor_id: actorId, parent_id: null, created_at_ms: 1,
      kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [{ type: "text", text: actorId }] },
    }];
  }
  const hub = fixtureSessionHub(actorId => ({
    actorId, store: stores.get(actorId)!, send: vi.fn(),
    readGrantPolicies: async () => ({
      editable: true, grants: buildCodingGrants(actorId === "b" ? "ask" : "auto-approve").map((grant, i) => ({
        ...grant, actor_id: actorId, grant_id: String(i), revoked_at_ms: null, created_at_ms: 1,
      })),
    }),
  }));
  const activated = activateUi({});
  const switchTo = async (actorId: string) => {
    await act(async () => { await hub.openOrFocus(actorId); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Permission mode" }).textContent)
      .toBe(actorId === "b" ? "Ask for approval" : "Auto-approve"));
  };
  render(<UiShellHost hub={hub} activated={activated} />);
  for (const actorId of ["a", "b", "c", "a", "b"]) await switchTo(actorId);
});

it("derives a title for an unopened historical session through a read-only preview", async () => {
  const projection = createInitialProjection("legacy", "duya.coding/v1", "PARKED", ["duya.conversation/v1"]);
  projection.entries = [{ actor_id: "legacy", entry_id: "msg", entry_seq: 1, parent_id: null, created_at_ms: 1,
    kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [{ type: "text", text: "Historic user prompt" }] },
  }];
  const close = vi.fn(async () => {});
  const readSession = vi.fn(async () => ({
    store: { getSnapshot: () => projection, subscribe: () => () => {} }, close,
  }));
  const onSelectSession = vi.fn();
  render(<UiShellHost activated={activateUi({})} projection={null} readSession={readSession} onSelectSession={onSelectSession}
    sessions={[{ actorId: "legacy", protocol: projection.protocol, traits: [], status: "PARKED", title: null, workspace: "/repo",
      cpSeq: 1, parentActorId: null, forkedFromActorId: null, createdAtMs: 99, updatedAtMs: 100 }]} />);
  expect(await screen.findByRole("button", { name: "Historic user prompt" })).toBeTruthy();
  expect(readSession).toHaveBeenCalledExactlyOnceWith("legacy");
  expect(close).toHaveBeenCalledOnce();
  expect(onSelectSession).not.toHaveBeenCalled();
});

it.each(["streaming", "approval"] as const)("changes permissions without waiting for the current %s", async (phase) => {
  const actorId = "active-coding";
  const store = fixtureSessionStore(actorId, "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]);
  const projection = store.getSnapshot();
  projection.turnStatus = "streaming";
  if (phase === "approval") {
    projection.pendingTraps = [{
      actor_id: actorId, trap_id: "pending", status: "OPEN", kind: "permission_approval",
      resource: "/process", action: "run", epoch: 1, created_at_ms: 1,
      effect_key: "effect", request_hash: "hash", prompt: {},
    }];
  }
  let grants = buildCodingGrants().map((grant, i) => ({
    ...grant, actor_id: actorId, grant_id: String(i), revoked_at_ms: null, created_at_ms: 1,
  }));
  const approveTrap = vi.fn();
  const denyTrap = vi.fn();
  const write = vi.fn(async (policies: Record<string, typeof grants[number]["policy"]>) => {
    grants = grants.map(grant => ({ ...grant, policy: policies[grant.grant_id] ?? grant.policy }));
    return { updated: true };
  });
  const hub = fixtureSessionHub(() => ({
    actorId, store, send: vi.fn(), approveTrap, denyTrap,
    readGrantPolicies: async () => ({ grants, editable: true }), setGrantPolicies: write,
  }));
  await hub.openOrFocus(actorId);
  render(<UiShellHost hub={hub} activated={activateUi({})} />);

  const trigger = screen.getByRole("button", { name: "Permission mode" });
  await waitFor(() => expect(trigger.textContent).toBe("Ask for approval"));
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Auto-approve/i }));
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Enable auto-approval", exact: true }));
  await waitFor(() => expect(trigger.textContent).toBe("Auto-approve"));

  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Ask for approval/i }));
  await waitFor(() => expect(trigger.textContent).toBe("Ask for approval"));
  expect(write).toHaveBeenCalledTimes(2);
  expect(approveTrap).not.toHaveBeenCalled();
  expect(denyTrap).not.toHaveBeenCalled();
  if (phase === "approval") expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
  expect(projection.turnStatus).toBe("streaming");
});
