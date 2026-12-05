/**
 * @vitest-environment jsdom
 */
import { fixtureSessionHub, fixtureSessionStore } from "../testing";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SessionSummary } from "@duya/plugin/session";
import { createInitialProjection } from "../../presentation/projection";
import type { UiExtension } from "../extensions/types";
import { activateUi, UiShellHost } from "./runtime/activation";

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
