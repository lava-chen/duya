/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialProjection, type SessionSummary } from "../../core/index.js";
import type { UiExtension } from "../extensions/types";
import { activateUi, UiShellHost } from "../runtime/activation";

afterEach(() => {
  cleanup();
});

describe("@duya/ui extension-driven WorkbenchShell & SandboxIframeHost", () => {
  it("renders sidebar sections, opens multi-card panel wall from extensions, and runs command palette", () => {
    const customExt: UiExtension = {
      name: "ext.custom-workbench",
      register(api) {
        api.registerSidebarSection?.({
          id: "ext.custom-sidebar",
          title: "Custom Links",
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
    expect(screen.getByText("Main Coding")).toBeTruthy();
    expect(screen.getByText("Custom Links")).toBeTruthy();

    // Open Inspector panel from built-in rail action.
    fireEvent.click(screen.getByText("Inspector"));
    expect(view.container.querySelector('[data-duya-inspector="actor_main"]')).toBeTruthy();

    // Open second panel from custom sidebar extension -> coexists on multi-card wall.
    fireEvent.click(screen.getByText("Open Git Graph"));
    expect(screen.getByTestId("git-graph-body").textContent).toBe("GRAPH_CONTENT");

    // Send a message from composer.
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "hello workbench" } });
    fireEvent.click(screen.getByText("Send"));
    expect(onSend).toHaveBeenCalledWith("hello workbench");

    // Open command palette and filter custom command.
    fireEvent.click(screen.getByLabelText("Open command palette"));
    const filter = screen.getByLabelText("Filter commands");
    fireEvent.change(filter, { target: { value: "custom-ping" } });
    expect(screen.getByText("/custom-ping")).toBeTruthy();
    fireEvent.click(screen.getByText("/custom-ping"));
  });

  it("mounts Tier-3 sandbox-iframe plugins with opaque sandbox and validates postMessage source", () => {
    const onRespond = vi.fn();
    const snap = createInitialProjection("actor_1", "duya.chat/v1", "ACTIVE", [
      "duya.conversation/v1",
    ]);

    const activated = activateUi({
      sandboxPlugins: [
        {
          pluginId: "acme.chart-app",
          title: "Chart App",
          html: "<div>Chart</div>",
        },
      ],
      onSandboxRespondInteraction: onRespond,
    });

    const view = render(<UiShellHost activated={activated} projection={snap} />);

    // Open sandbox panel via Command Palette.
    fireEvent.click(screen.getByLabelText("Open command palette"));
    fireEvent.click(screen.getByText("Panel: Chart App"));

    const iframe = view.container.querySelector(
      'iframe[data-duya-sandbox-plugin="acme.chart-app"]',
    ) as HTMLIFrameElement | null;
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");

    // Spoofed message from non-iframe source is rejected.
    fireEvent(
      window,
      new MessageEvent("message", {
        data: {
          source: "duya-sandbox",
          type: "respond_interaction",
          payload: { id: "spoof", value: "bad" },
        },
        source: window,
      }),
    );
    expect(onRespond).not.toHaveBeenCalled();

    // Message matching iframe.contentWindow is forwarded safely.
    fireEvent(
      window,
      new MessageEvent("message", {
        data: {
          source: "duya-sandbox",
          type: "respond_interaction",
          payload: { id: "int_ok", value: { ok: true } },
        },
        source: iframe!.contentWindow,
      }),
    );
    expect(onRespond).toHaveBeenCalledWith("int_ok", { ok: true }, false);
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
  const { SessionStore } = await import("../../core/index.js");
  const { UiSessionHub } = await import("../../core/index.js");
  const send = vi.fn(async () => ({ seq: 1, actor_woken: true }));
  const client = { openSession: async (actorId: string) => ({ actorId, store: new SessionStore(actorId, "test", "ACTIVE", ["duya.conversation/v1"]), send, close: async () => {} }) };
  const hub = new UiSessionHub({ client: client as unknown as import("../../core/index.js").DuyaSessionClient });
  await hub.openOrFocus("actor");
  const view = render(<UiShellHost activated={activateUi({})} hub={hub} />);
  fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "hello" } });
  fireEvent.click(screen.getByText("Send"));
  expect(send).toHaveBeenCalledWith({ kind: "user_msg", content: [{ type: "text", text: "hello" }] });
  view.unmount(); await hub.dispose();
});

it("sends a steer payload while the active session is running", async () => {
  const { SessionStore } = await import("../../core/index.js");
  const { UiSessionHub } = await import("../../core/index.js");
  const store = new SessionStore("actor", "test", "ACTIVE", ["duya.conversation/v1"]);
  store.getSnapshot().running = true;
  const steer = vi.fn(async () => ({ seq: 1, actor_woken: true }));
  const client = { openSession: async () => ({ actorId: "actor", store, steer, send: vi.fn(), close: async () => {} }) };
  const hub = new UiSessionHub({ client: client as unknown as import("../../core/index.js").DuyaSessionClient });
  await hub.openOrFocus("actor");
  const view = render(<UiShellHost activated={activateUi({})} hub={hub} />);
  fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "adjust" } });
  fireEvent.click(screen.getByText("Steer"));
  expect(steer).toHaveBeenCalledWith({ kind: "steer", content: [{ type: "text", text: "adjust" }] });
  view.unmount(); await hub.dispose();
});
