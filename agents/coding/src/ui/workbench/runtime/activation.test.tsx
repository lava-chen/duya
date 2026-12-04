/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialProjection } from "../../../presentation/projection";
import type { UiExtension } from "../../extensions/types";
import {
  activateUi,
  DEFAULT_UI_SHELL_ID,
  UiSessionTimeline,
} from "./activation";

afterEach(() => {
  cleanup();
});

describe("Coding UI extension activation", () => {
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

    const protocol: UiExtension = {
      name: "test.protocol",
      register(api) {
        api.registerRenderer({
          id: "test.protocol.edit",
          tier: "protocol",
          protocol: "test.agent/v1",
          toolName: "edit",
          renderToolCall: (_name, input) => <span>edit {String(input.path)}</span>,
        });
      },
    };
    const activated = activateUi({ extraExtensions: [greedyTrait, protocol] });
    const ctx = activated.registry.createContext({
      theme: "dark",
      rawMode: false,
      protocol: "test.agent/v1",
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
      markdownId: "ext.upper-md",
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

  it("resolves custom UiShellRegistration by ID", () => {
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
    expect(defaultAct.shell?.id).toBe(DEFAULT_UI_SHELL_ID);

    const explicitAct = activateUi({
      shellId: "ext.compact-shell",
      extraExtensions: [customShellExt],
    });
    expect(explicitAct.shell?.id).toBe("ext.compact-shell");
  });
});
