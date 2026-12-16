/**
 * @vitest-environment jsdom
 */
import { fixtureSessionHub, fixtureSessionStore } from "../testing";
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SessionSummary } from "@duya/plugin/session";
import { createInitialProjection } from "../../presentation/projection";
import { buildCodingGrants } from "../../permissions";
import type { UiExtension } from "../extensions/types";
import { activateUi, UiShellHost } from "./runtime/activation";
import { sessionViewStore } from "../views/workbench/session-view-state";
import { createCodingUiExtension } from "../coding-extension";

if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

afterEach(() => {
  cleanup();
});

describe("@duya/ui extension-driven WorkbenchShell & SandboxIframeHost", () => {
  it("keeps the original grouping and filter controls when a status returns no sessions", async () => {
    const saved = sessionViewStore.getState();
    try {
      sessionViewStore.update({ statusFilter: [], workspaceFilter: [], groupBy: "workspace", collapsedGroups: [] });
      const sessions: SessionSummary[] = [{
        actorId: "actor_filter", protocol: "duya.coding/v1", traits: ["duya.conversation/v1"],
        status: "PARKED", title: "Only chat", workspace: "/filter-fixture",
        cpSeq: 1, parentActorId: null, forkedFromActorId: null, createdAtMs: 100, updatedAtMs: 100,
      }];
      render(<UiShellHost activated={activateUi({})} projection={null} sessions={sessions} />);
      expect(screen.getByRole("button", { name: "Only chat" })).toBeTruthy();
      const openStatus = async (name: string) => {
        fireEvent.click(screen.getByRole("button", { name }));
        const root = await screen.findByRole("menu", { name });
        expect(within(root).getByRole("menuitem", { name: /Group by/ })).toBeTruthy();
        fireEvent.keyDown(within(root).getByRole("menuitem", { name: "Status" }), { key: "ArrowRight" });
        return within(await screen.findByRole("menu", { name: "Status" })).getByRole("menuitemcheckbox", { name: "Failed" });
      };
      fireEvent.click(await openStatus("Filter filter-fixture"));
      expect(screen.getByText("No matching sessions")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Only chat" })).toBeNull();
      const selected = await openStatus("Filter sessions");
      expect(selected).toHaveAttribute("aria-checked", "true");
      fireEvent.click(selected);
      expect(screen.getByRole("button", { name: "Only chat" })).toBeTruthy();
      expect(sessionViewStore.getState().groupBy).toBe("workspace");
    } finally {
      cleanup();
      sessionViewStore.update(saved);
    }
  });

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
  expect((await screen.findByRole("menuitemcheckbox", { name: "Model-recommended", exact: true })).getAttribute("aria-checked")).toBe("true");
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
  for (const actorId of ["a", "b"]) {
    stores.get(actorId)!.getSnapshot().permissionState = {
      mode: actorId === "b" ? "ask" : "full-pass",
      sessionRules: [],
      persistedRules: [],
    };
  }
  const hub = fixtureSessionHub(actorId => ({
    actorId, store: stores.get(actorId)!, send: vi.fn(),
    readGrantPolicies: async () => ({
      editable: true, grants: buildCodingGrants(actorId === "b" ? "ask" : "auto-approve", { kernelGrantPolicy: actorId === "b" ? "ask" : "allow" }).map((grant, i) => ({
        ...grant, actor_id: actorId, grant_id: String(i), revoked_at_ms: null, created_at_ms: 1,
      })),
    }),
  }));
  const activated = activateUi({});
  const switchTo = async (actorId: string) => {
    await act(async () => { await hub.openOrFocus(actorId); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Permission mode" }).textContent)
      .toBe(actorId === "b" ? "Ask" : "Full Pass"));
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
  let grants = buildCodingGrants("ask", { kernelGrantPolicy: "ask" }).map((grant, i) => ({
    ...grant, actor_id: actorId, grant_id: String(i), revoked_at_ms: null, created_at_ms: 1,
  }));
  const approveTrap = vi.fn();
  const denyTrap = vi.fn();
  const send = vi.fn(async () => ({ seq: 1 }));
  const write = vi.fn(async (policies: Record<string, typeof grants[number]["policy"]>) => {
    grants = grants.map(grant => ({ ...grant, policy: policies[grant.grant_id] ?? grant.policy }));
    return { updated: true };
  });
  projection.permissionState = { mode: "ask", sessionRules: [], persistedRules: [] };
  const hub = fixtureSessionHub(() => ({
    actorId, store, send, approveTrap, denyTrap,
    readGrantPolicies: async () => ({ grants, editable: true }), setGrantPolicies: write,
  }));
  await hub.openOrFocus(actorId);
  render(<UiShellHost hub={hub} activated={activateUi({})} />);

  const trigger = screen.getByRole("button", { name: "Permission mode" });
  await waitFor(() => expect(trigger.textContent).toBe("Ask"));
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /^Full Pass\b/i }));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Enable Full Pass", exact: true }));
  await waitFor(() => expect(trigger.textContent).toBe("Full Pass"));

  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /^Ask\b/i }));
  await waitFor(() => expect(trigger.textContent).toBe("Ask"));
  expect(send).toHaveBeenCalledTimes(2);
  expect(approveTrap).not.toHaveBeenCalled();
  expect(denyTrap).not.toHaveBeenCalled();
  if (phase === "approval") expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
  expect(projection.turnStatus).toBe("streaming");
});

it("keeps a compact blank composer and starts Plan via the slash command", async () => {
  const submit = vi.fn(async () => true);
  render(<UiShellHost activated={activateUi({})} projection={null}
    newChat={{ pending: false, selectors: null, submit }} />);
  const field = screen.getByRole("textbox", { name: "Message input" });
  const send = screen.getByRole("button", { name: "Send", exact: true });
  expect(field.closest("form")?.getAttribute("data-variant")).toBe("compact");
  expect(screen.queryByRole("button", { name: "Plan", exact: true })).toBeNull();
  fireEvent.change(field, { target: { value: "/plan" } });
  fireEvent.click(send);
  await waitFor(() => expect(field.getAttribute("placeholder")).toMatch(/^Plan mode/));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "/plan off" } });
  fireEvent.click(send);
  await waitFor(() => expect(field.getAttribute("placeholder")).not.toMatch(/^Plan mode/));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "/plan" } });
  fireEvent.click(send);
  await waitFor(() => expect(field.getAttribute("placeholder")).toMatch(/^Plan mode/));
  fireEvent.change(field, { target: { value: "Explore the docs" } });
  fireEvent.click(send);
  await waitFor(() => expect(submit).toHaveBeenCalledWith("Explore the docs", undefined, undefined, undefined, { action: "start" }));
});

it("reviews the current Plan card and sends one revision-bound implementation request", async () => {
  const id = "actor_plan";
  const store = fixtureSessionStore(id, "duya.coding/v1", "PARKED", ["duya.conversation/v1"]);
  const send = vi.fn(async () => ({ seq: 9, actor_woken: true }));
  const hub = fixtureSessionHub(() => ({ actorId: id, store, send }));
  const snap = createInitialProjection(id, "duya.coding/v1", "PARKED");
  snap.entries = [
    { entry_id: "mode", actor_id: id, parent_id: null, kind: "coding.plan_state", entry_seq: 1,
      data: { epoch: "a" }, created_at_ms: 1 },
    { entry_id: "stale", actor_id: id, parent_id: "mode", kind: "conversation.tool_result", entry_seq: 2,
      data: { toolName: "submit_plan", ok: true, output: { epoch: "previous", markdown: "Hidden draft" } }, created_at_ms: 2 },
    { entry_id: "approved-revision", actor_id: id, parent_id: "stale", kind: "conversation.tool_result", entry_seq: 3,
      data: { toolName: "submit_plan", ok: true, output: { epoch: "a", markdown: "Read the architecture first." } }, created_at_ms: 3 },
  ];
  await hub.openOrFocus(id);
  render(<UiShellHost activated={activateUi({})} hub={hub} projection={snap} />);
  const card = screen.getByRole("region", { name: "Plan review" });
  expect(within(card).getByText("Read the architecture first.")).toBeTruthy();
  expect(within(card).queryByText("Hidden draft")).toBeNull();
  fireEvent.click(within(card).getByRole("button", { name: "Refine plan" }));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message input" }));
  fireEvent.click(within(card).getByRole("button", { name: "Start implementation" }));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    kind: "user_msg", plan: { action: "approve", revision: "approved-revision" },
  }), "coding-plan-approve:approved-revision");
});

it("renders the named child report once and leaves raw JSON to the inspector", () => {
  const projection = createInitialProjection("parent", "duya.coding/v1", "PARKED");
  const report = { child_actor_id: "child", task_id: "one", name: "Composer reviewer",
    taskBrief: "Check the MCP picker", status: "completed", summary: "The picker reuses shared menu styles.",
    changed_files: [], verification: ["Checked picker events"], artifacts: [], open_questions: [] };
  projection.entries = [
    {kind:"conversation.tool_result",data:{toolName:"wait_agent",ok:true,output:{results:[report]},toolCallId:"wait"}},
    {kind:"coding.subagent_report",data:report},
  ].map((entry,index)=>({...entry,actor_id:"parent",entry_id:`parent-${index}`,entry_seq:index+1,
    parent_id:null,created_at_ms:index}));
  const active = activateUi({});
  const view = render(<UiShellHost activated={active} projection={projection} />);
  const reports = view.container.querySelectorAll("[data-duya-subagent-report]");
  expect(reports).toHaveLength(1);
  expect(reports[0]!.querySelector("strong")).toHaveTextContent("From Composer reviewer");
  expect(reports[0]!.querySelector("summary")).toHaveTextContent("The picker reuses shared menu styles.");
  expect(within(reports[0] as HTMLElement).getByText("Check the MCP picker")).toBeTruthy();
  const child = createInitialProjection("child", "duya.coding/v1", "PARKED");
  child.entries = [
    {kind:"conversation.assistant_turn",data:{content:[{type:"text",text:JSON.stringify(report)}]}},
    {kind:"coding.subagent_result",data:report},
  ].map((entry,index)=>({...entry,actor_id:"child",entry_id:`child-${index}`,entry_seq:index+1,
    parent_id:null,created_at_ms:index}));
  view.rerender(<UiShellHost activated={active} projection={child} />);
  expect(screen.queryByText(JSON.stringify(report))).toBeNull();
  const childReports = view.container.querySelectorAll("[data-duya-subagent-report]");
  expect(childReports).toHaveLength(1);
  expect(childReports[0]!.querySelector("summary")).toHaveTextContent(report.summary);
  view.rerender(<UiShellHost activated={active} projection={child} rawMode />);
  expect(screen.getByText("coding.subagent_result")).toBeTruthy();
});

it("automatically loads older pages when scrolling up and preserves the reading position", async () => {
  const activated = activateUi({});
  const recent = { ...createInitialProjection("history", "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]),
    hasOlderEntries: true,
    entries: [{ actor_id: "history", entry_id: "e2", entry_seq: 2, parent_id: "e1", created_at_ms: 2,
      kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [{ type: "text", text: "Newer message" }] } }],
  } satisfies ReturnType<typeof createInitialProjection>;
  const earlier = { ...recent, hasOlderEntries: false, entries: [{
    ...recent.entries[0]!, entry_id: "e1", entry_seq: 1, parent_id: null,
    data: {kind:"conversation.user_msg", content:[{type:"text",text:"Older message"}]},
  }, ...recent.entries] };
  const loadOlderEntries = vi.fn(async () => {});
  const hub = fixtureSessionHub(actorId => ({ actorId, loadOlderEntries,
    store: {getSnapshot: () => recent, subscribe: () => () => {}},
  }));
  await hub.openOrFocus("history");
  const view = render(<UiShellHost activated={activated} hub={hub} projection={recent} />);
  const scroll = view.container.querySelector<HTMLElement>("[data-duya-conversation-scroll]")!;
  let height = 1500;
  Object.defineProperty(scroll, "scrollHeight", {get:()=>height});
  Object.defineProperty(scroll, "clientHeight", {get:()=>500});
  scroll.scrollTop = 110;
  fireEvent.scroll(scroll);
  expect(loadOlderEntries).not.toHaveBeenCalled();
  await act(async () => {
    scroll.scrollTop = 20;
    fireEvent.scroll(scroll);
    fireEvent.scroll(scroll);
    fireEvent.wheel(scroll, { deltaY: -120 });
  });
  expect(loadOlderEntries).toHaveBeenCalledTimes(1);
  height = 1990;
  view.rerender(<UiShellHost activated={activated} hub={hub} projection={earlier} />);
  expect(screen.getByText("Older message")).toBeTruthy();
  expect(screen.getByText("Newer message")).toBeTruthy();
  expect(scroll.scrollTop).toBe(510);
  expect(screen.queryByRole("button", {name:"Load earlier messages"})).toBeNull();
});

it("offers retry after a failed history page without auto-retrying every upward gesture", async () => {
  const activated = activateUi({});
  const projection = { ...createInitialProjection("history", "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]),
    hasOlderEntries: true,
    entries: [{ actor_id: "history", entry_id: "e2", entry_seq: 2, parent_id: "e1", created_at_ms: 2,
      kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [{ type: "text", text: "Recent" }] } }],
  } satisfies ReturnType<typeof createInitialProjection>;
  const loadOlderEntries = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const hub = fixtureSessionHub(actorId => ({ actorId, loadOlderEntries,
    store: {getSnapshot: () => projection, subscribe: () => () => {}},
  }));
  await hub.openOrFocus("history");
  const view = render(<UiShellHost activated={activated} hub={hub} projection={projection} />);
  const scroll = view.container.querySelector<HTMLElement>("[data-duya-conversation-scroll]")!;
  fireEvent.wheel(scroll, { deltaY: 100 });
  expect(loadOlderEntries).not.toHaveBeenCalled();
  fireEvent.wheel(scroll, { deltaY: -120 });
  const retry = await screen.findByRole("button", { name: "Could not load. Try again." });
  fireEvent.wheel(scroll, { deltaY: -120 });
  expect(loadOlderEntries).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(retry); });
  expect(loadOlderEntries).toHaveBeenCalledTimes(2);
});

it("focuses the original Agent question through Session Tail without submitting a response", () => {
  const projection = createInitialProjection("actor_q", "duya.coding/v1", "ACTIVE");
  projection.pendingInteraction = {
    id: "active_question", uiKind: "coding.question", assistantEntryId: "e", toolCallId: "call", toolName: "ask_user",
    payload: { questions: [{ id: "mode", question: "Choose mode", options: [{ label: "Fast" }, { label: "Full" }] }] },
  };
  const respond = vi.fn();
  const { container } = render(<UiShellHost
    activated={activateUi({ extraExtensions: [createCodingUiExtension()] })}
    projection={projection} onRespondInteraction={respond} sidebarHost={{
      mount: document.createElement("div"), titleActionsMount: document.createElement("div"), reportNavigation() {},
    }} />);
  fireEvent.click(screen.getByRole("button", { name: "Show workspace rail" }));
  const rail = screen.getByRole("complementary", { name: "Session Rail" });
  fireEvent.click(within(rail).getByRole("button", { name: /Agent question/ }));
  const target = container.querySelector('[data-duya-pending-target="question:active_question"]')!;
  expect(document.activeElement).toBe(target);
  expect(target).toHaveTextContent("Choose mode");
  expect(respond).not.toHaveBeenCalled();
});

it("stacks live approvals and questions directly above the composer without replacing its draft", async () => {
  const activated = activateUi({ extraExtensions: [createCodingUiExtension()] });
  const actorId = "actor_with_dock";
  const store = fixtureSessionStore(actorId, "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]);
  const projection = store.getSnapshot();
  projection.pendingInteraction = {
    id: "active-question", uiKind: "coding.question", assistantEntryId: "e", toolCallId: "call", toolName: "ask_user",
    payload: { questions: [{ id: "mode", question: "Choose mode", options: [{ label: "Fast" }, { label: "Full" }] }] },
  };
  projection.backgroundInteraction = projection.pendingInteraction;
  projection.pendingTraps = [{
    actor_id: actorId, trap_id: "dock-approval", status: "OPEN", kind: "permission_approval",
    resource: "/process", action: "run", epoch: 1, created_at_ms: 1,
    effect_key: "effect", request_hash: "hash", prompt: { args: { command: "printf hello" } },
  }];
  const respond = vi.fn();
  const hub = fixtureSessionHub(() => ({ actorId, store, send: vi.fn(), approveTrap: vi.fn(), denyTrap: vi.fn() }));
  await hub.openOrFocus(actorId);
  const { container } = render(<UiShellHost hub={hub} activated={activated} onRespondInteraction={respond} />);
  const dock = container.querySelector("[data-duya-composer-cards]")!;
  const composer = screen.getByRole("textbox", { name: "Message input" });
  expect(dock.nextElementSibling).toBe(composer.closest("form"));
  expect(dock.children).toHaveLength(2);
  expect(dock.children[0]).toHaveAttribute("data-duya-pending-target", "approval:dock-approval");
  expect(container.querySelector("[data-duya-timeline] [data-duya-interaction]")).toBeNull();
  fireEvent.change(composer, { target: { value: "Keep this draft" } });
  const card = within(dock.children[1] as HTMLElement);
  const fast = card.getByRole("button", { name: "Fast" });
  fast.focus();
  fireEvent.keyDown(fast, { key: "ArrowDown" });
  expect(card.getByRole("button", { name: "Full" })).toHaveFocus();
  fireEvent.click(card.getByRole("button", { name: "Full" }));
  expect(respond).not.toHaveBeenCalled();
  fireEvent.click(card.getByRole("button", { name: "Submit" }));
  await waitFor(() => expect(respond).toHaveBeenCalledExactlyOnceWith("active-question", { mode: "Full" }));
  expect(composer).toHaveValue("Keep this draft");
});

it("times the first real Coding output once, excluding startup and an empty session", async () => {
  const activated = activateUi({});
  const measure = vi.fn();
  const original = performance.measure;
  performance.measure = measure;
  try {
    const view = render(<UiShellHost activated={activated} projection={null}
      newChat={{ pending: false, selectors: null, submit: async () => true }} />);
    const field = screen.getByRole("textbox", { name: "Message input" });
    fireEvent.change(field, { target: { value: "Read the repo" } });
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(field).toHaveValue(""));
    const projection = createInitialProjection("new", "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]);
    view.rerender(<UiShellHost activated={activated} projection={projection} />);
    const name = "duya.coding.submit-to-first-output-dom";
    const measurements = () => measure.mock.calls.filter(([key]) => key === name);
    expect(measurements()).toHaveLength(0);
    const live = { callId: "live", actorId: "new", kind: "model" as const, text: "", thinking: "Reading files",
      toolCalls: {}, stdout: "", stderr: "", rawChunks: [], lastChunkIndex: 0 };
    for (const thinking of ["Reading files", "Reading files now"]) {
      view.rerender(<UiShellHost activated={activated} projection={{ ...projection,
        ephemeralByCallId: { live: { ...live, thinking } } }} />);
      expect(screen.getByText(thinking)).toBeVisible();
      expect(measurements()).toHaveLength(1);
    }
  } finally {
    performance.measure = original;
  }
});
