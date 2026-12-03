/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialProjection } from "@duya/client";
import type { UiExtension } from "../extensions/types";
import {
  activateUi,
  DEFAULT_UI_SHELL_ID,
  parseDeclarativeUiTheme,
  UiExtensionProvider,
  UiSessionTimeline,
} from "./activation";

afterEach(() => {
  cleanup();
});

describe("@duya/ui UiExtensionRegistry & ClientActivationPlan", () => {
  it("enforces strict tier ordering (user > protocol > trait > raw) in UiExtensionRegistry", () => {
    const greedyTrait: UiExtension = {
      name: "test.greedy-trait",
      register(api) {
        api.registerRenderer({
          id: "greedy.trait.edit",
          tier: "trait",
          trait: "duya.conversation/v1",
          toolName: "edit",
          priority: 9999,
          renderToolCall: () => <span>GREEDY_TRAIT</span>,
        });
      },
    };

    const activated = activateUi({ extraExtensions: [greedyTrait] });
    const ctx = activated.registry.createContext({
      theme: "dark",
      rawMode: false,
      protocol: "duya.coding/v1",
      traits: ["duya.conversation/v1"],
      markdown: activated.markdown,
    });

    const protocolRender = render(
      <>{activated.registry.resolveToolCallNode("edit", { path: "src/app.ts" }, ctx)}</>,
    );
    expect(protocolRender.container.textContent).toContain("edit");
    expect(protocolRender.container.textContent).toContain("src/app.ts");
    expect(protocolRender.container.textContent).not.toContain("GREEDY_TRAIT");
    protocolRender.unmount();

    activated.registry.registerRenderer({
      id: "user.override.edit",
      tier: "user",
      toolName: "edit",
      renderToolCall: () => <span>USER_OVERRIDE</span>,
    });

    const userRender = render(
      <>{activated.registry.resolveToolCallNode("edit", { path: "src/app.ts" }, ctx)}</>,
    );
    expect(userRender.container.textContent).toBe("USER_OVERRIDE");
  });

  it("renders non-coding trait agents (conversation, artifacts, interaction) and handles generic responses", () => {
    let snap = createInitialProjection("research_1", "duya.research/v1", "ACTIVE", [
      "duya.conversation/v1",
      "duya.artifacts/v1",
      "duya.interaction/v1",
    ]);
    snap.entries = [
      {
        actor_id: "research_1",
        entry_id: "e_1",
        entry_seq: 1,
        parent_id: null,
        kind: "conversation.assistant_turn",
        data: {
          kind: "conversation.assistant_turn",
          sourceCallId: "c1",
          modelProfile: "default",
          content: [{ type: "text", text: "**Research** ready" }],
          stopReason: "end_turn",
        },
        created_at_ms: 100,
      },
      {
        actor_id: "research_1",
        entry_id: "e_2",
        entry_seq: 2,
        parent_id: "e_1",
        kind: "artifacts.item",
        data: {
          kind: "artifacts.item",
          artifactId: "art_1",
          artifactKind: "report",
          title: "Summary.md",
        },
        created_at_ms: 101,
      },
    ];
    snap = {
      ...snap,
      widgetsByKey: {
        status_note: { key: "status_note", content: ["Step 1 done"] },
      },
      pendingInteraction: {
        id: "int_1",
        uiKind: "research.confirm",
        assistantEntryId: "e_1",
        toolCallId: "tc_1",
        toolName: "confirm_source",
        payload: { prompt: "Continue scan?" },
      },
    };

    const respondInteraction = vi.fn();
    render(
      <UiSessionTimeline projection={snap} respondInteraction={respondInteraction} />,
    );

    expect(screen.getByText("Research")).toBeTruthy();
    expect(screen.getByText("Summary.md")).toBeTruthy();
    expect(screen.getByText("Step 1 done")).toBeTruthy();

    const input = screen.getByLabelText("Continue scan?");
    fireEvent.change(input, { target: { value: "yes" } });
    fireEvent.click(screen.getByText("Submit"));
    expect(respondInteraction).toHaveBeenCalledWith("int_1", "yes");
  });

  it("specializes duya.coding/v1 todo widgets and coding.question interactions", () => {
    let snap = createInitialProjection("coding_1", "duya.coding/v1", "ACTIVE");
    snap = {
      ...snap,
      widgetsByKey: {
        todo: {
          key: "todo",
          content: {
            items: [
              { content: "Wire registry", status: "completed" },
              { content: "Add tests", status: "in_progress" },
            ],
          },
        },
      },
      pendingInteraction: {
        id: "q_1",
        uiKind: "coding.question",
        assistantEntryId: "e_1",
        toolCallId: "tc_1",
        toolName: "ask_user",
        payload: {
          questions: [
            {
              id: "mode",
              question: "Choose mode",
              options: [
                { label: "Fast", description: "Skip optional checks" },
                { label: "Full", description: "Run full suite" },
              ],
            },
          ],
        },
      },
    };

    const respondInteraction = vi.fn();
    render(
      <UiSessionTimeline projection={snap} respondInteraction={respondInteraction} />,
    );

    expect(screen.getByText("Tasks")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.getByText("Wire registry")).toBeTruthy();

    fireEvent.click(screen.getByText("Full"));
    expect(respondInteraction).toHaveBeenCalledWith("q_1", { mode: "Full" });
  });

  it("supports multi-question and multiSelect coding.question payloads", () => {
    let snap = createInitialProjection("coding_2", "duya.coding/v1", "ACTIVE");
    snap = {
      ...snap,
      pendingInteraction: {
        id: "q_2",
        uiKind: "coding.question",
        assistantEntryId: "e_2",
        toolCallId: "tc_2",
        toolName: "ask_user",
        payload: {
          questions: [
            {
              id: "targets",
              question: "Select targets",
              multiSelect: true,
              options: [{ label: "Web" }, { label: "Desktop" }, { label: "CLI" }],
            },
            {
              id: "env",
              question: "Target environment",
              options: [{ label: "Staging" }, { label: "Production" }],
            },
          ],
        },
      },
    };

    const respondInteraction = vi.fn();
    render(
      <UiSessionTimeline projection={snap} respondInteraction={respondInteraction} />,
    );

    fireEvent.click(screen.getByText("Web"));
    fireEvent.click(screen.getByText("CLI"));
    fireEvent.click(screen.getByText("Staging"));
    fireEvent.click(screen.getByText("Send"));
    expect(respondInteraction).toHaveBeenCalledWith("q_2", {
      targets: ["Web", "CLI"],
      env: "Staging",
    });
  });

  it("supports ClientActivationPlan bindings.markdown, custom code fences, and plain-text fallback", () => {
    const mermaidExt: UiExtension = {
      name: "ext.mermaid",
      register(api) {
        api.registerCodeFenceRenderer?.({
          id: "ext.mermaid.fence",
          languages: ["mermaid"],
          render: (lang, code) => (
            <div data-testid="mermaid-box">{`${lang}:${code.trim()}`}</div>
          ),
        });
      },
    };

    const withFence = activateUi({ extraExtensions: [mermaidExt] });
    const fencedView = render(
      <>{withFence.markdown.render({ source: "```mermaid\ngraph LR;\n```" })}</>,
    );
    expect(fencedView.getByTestId("mermaid-box").textContent).toBe("mermaid:graph LR;");
    fencedView.unmount();

    const customMdExt: UiExtension = {
      name: "ext.custom-md",
      register(api) {
        api.registerMarkdownRenderer?.({
          id: "ext.upper-md",
          render: ({ source }) => <div data-testid="upper">{source.toUpperCase()}</div>,
        });
      },
    };
    const customActivated = activateUi({
      plan: { target: "web", bindings: { markdown: "ext.upper-md" } },
      extraExtensions: [customMdExt],
    });
    expect(customActivated.markdown.id).toBe("ext.upper-md");
    const customView = render(
      <>{customActivated.markdown.render({ source: "hello" })}</>,
    );
    expect(customView.getByTestId("upper").textContent).toBe("HELLO");
    customView.unmount();

    const fallbackActivated = activateUi({ includeBuiltins: false });
    expect(fallbackActivated.markdown.id).toBe("builtin.plaintext-fallback");
    const fallbackView = render(
      <>{fallbackActivated.markdown.render({ source: "# Raw Title" })}</>,
    );
    expect(fallbackView.container.textContent).toContain("# Raw Title");
  });

  it("applies declarative theme tokens via CSS custom properties and cleans up on unmount", () => {
    const parsed = parseDeclarativeUiTheme({
      accent: "#112233",
      "light.--main-bg": "#fafafa",
      "dark.--main-bg": "#111111",
      "--unsafe": "red; background: url(evil)",
    });
    expect(parsed.common?.["--accent"]).toBe("#112233");
    expect(parsed.common?.["--unsafe"]).toBeUndefined();

    const target = document.createElement("div");
    const activated = activateUi({
      plan: { target: "desktop", bindings: { theme: "ocean" } },
      resolvedThemes: [
        {
          pluginId: "acme.theme",
          themeId: "ocean",
          tokens: {
            accent: "#2563eb",
            "dark.--main-bg": "#0f172a",
            "light.--main-bg": "#f8fafc",
          },
        },
        {
          pluginId: "acme.other",
          themeId: "ignored",
          tokens: { accent: "#ef4444" },
        },
      ],
    });

    const view = render(
      <UiExtensionProvider activated={activated} theme="dark" targetElement={target}>
        <div>ready</div>
      </UiExtensionProvider>,
    );
    expect(target.style.getPropertyValue("--accent")).toBe("#2563eb");
    expect(target.style.getPropertyValue("--main-bg")).toBe("#0f172a");

    view.rerender(
      <UiExtensionProvider activated={activated} theme="light" targetElement={target}>
        <div>ready</div>
      </UiExtensionProvider>,
    );
    expect(target.style.getPropertyValue("--main-bg")).toBe("#f8fafc");

    view.unmount();
    expect(target.style.getPropertyValue("--accent")).toBe("");
  });

  it("resolves custom UiShellRegistration via plan.activeShell", () => {
    const customShellExt: UiExtension = {
      name: "ext.shell",
      register(api) {
        api.registerShell?.({
          id: "ext.compact-shell",
          name: "Compact",
          render: () => <div data-testid="compact-shell">COMPACT</div>,
        });
      },
    };

    const defaultAct = activateUi({ extraExtensions: [customShellExt] });
    expect(defaultAct.plan.activeShell).toBe(DEFAULT_UI_SHELL_ID);
    expect(defaultAct.shell?.id).toBe(DEFAULT_UI_SHELL_ID);

    const explicitAct = activateUi({
      plan: { activeShell: "ext.compact-shell" },
      extraExtensions: [customShellExt],
    });
    expect(explicitAct.shell?.id).toBe("ext.compact-shell");
  });
});
