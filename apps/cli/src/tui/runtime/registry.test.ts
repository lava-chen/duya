import { describe, expect, it } from "vitest";
import { createInitialProjection } from "@duya/agent-coding/presentation";
import { timelineBlocks } from "../rendering/styled-timeline.js";
import { createBuiltinTuiRegistry } from "../extensions/builtin/index.js";
import { themeFor } from "../theme.js";

describe("TuiExtensionRegistry", () => {
  it("enforces strict tier ordering (user > protocol > trait > raw) regardless of priority", () => {
    const registry = createBuiltinTuiRegistry([
      {
        name: "greedy-trait",
        register(api) {
          api.registerRenderer({
            id: "greedy.trait.tool_call",
            tier: "trait",
            trait: "duya.conversation/v1",
            toolName: "edit",
            priority: 9999,
            renderToolCall: () => [{ id: "greedy", key: "g", render: () => [{ spans: [{ text: "GREEDY_TRAIT" }] }] }],
          });
        },
      },
      {
        name: "demo-protocol",
        register(api) {
          api.registerRenderer({
            id: "demo.protocol.tool_call",
            tier: "protocol",
            protocol: "duya.demo/v1",
            renderToolCall: (name) => [
              { id: "proto", key: name, render: () => [{ spans: [{ text: `PROTO:${name}` }] }] },
            ],
          });
        },
      },
    ]);

    const { palette } = themeFor("dark");
    const markdown = registry.resolveMarkdownService();
    const ctx = registry.createContext({
      cols: 80,
      theme: "dark",
      palette,
      rawMode: false,
      markdown,
      linkContext: {},
      protocol: "duya.demo/v1",
      traits: ["duya.conversation/v1"],
    });

    const protocolText = registry
      .resolveToolCallBlocks("edit", { path: "a.ts", oldText: "old", newText: "new" }, ctx)
      .flatMap((b) => b.render(80))
      .flatMap((l) => l.spans.map((s) => s.text))
      .join("");
    expect(protocolText).toContain("PROTO:edit");
    expect(protocolText).not.toContain("GREEDY_TRAIT");

    // A user-tier renderer overrides protocol-tier cleanly.
    registry.registerRenderer({
      id: "user.override.edit",
      tier: "user",
      toolName: "edit",
      renderToolCall: () => [{ id: "user", key: "u", render: () => [{ spans: [{ text: "USER_OVERRIDE" }] }] }],
    });
    const userText = registry
      .resolveToolCallBlocks("edit", { path: "a.ts" }, ctx)
      .flatMap((b) => b.render(80))
      .flatMap((l) => l.spans.map((s) => s.text))
      .join("");
    expect(userText).toBe("USER_OVERRIDE");
  });

  it("renders non-coding Conversation agents via traits and supports interaction widgets/prompts", () => {
    const registry = createBuiltinTuiRegistry([
      {
        name: "research-interaction",
        register(api) {
          api.registerRenderer({
            id: "research.prompt",
            tier: "protocol",
            protocol: "duya.research/v1",
            uiKind: "research.confirm",
            renderInteraction: (req) => [
              { spans: [{ text: `CONFIRM:${String((req.payload as { prompt?: string }).prompt ?? "")}` }] },
            ],
            formatInteractionResponse: (_req, raw) => ({ approved: raw === "yes" }),
          });
        },
      },
    ]);
    const { palette } = themeFor("dark");
    const markdown = registry.resolveMarkdownService();

    let snap = createInitialProjection("research_1", "duya.research/v1", "ACTIVE", [
      "duya.conversation/v1",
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
    ];

    const blocks = timelineBlocks(snap, "dark", false, markdown, 0, {}, registry, 80);
    const rendered = blocks
      .flatMap((b) => b.render(80))
      .flatMap((l) => l.spans.map((s) => s.text))
      .join("");
    expect(rendered).toContain("assistant");
    expect(rendered).toContain("Research ready");
    expect(rendered).not.toContain("**Research**");

    const ctx = registry.createContext({
      cols: 80,
      theme: "dark",
      palette,
      rawMode: false,
      markdown,
      linkContext: {},
      protocol: snap.protocol,
      traits: snap.traits,
    });
    const widgetText = registry
      .resolveWidgetBlocks("todo", { key: "todo", placement: "aboveEditor", content: ["[~] 1: Check"] }, ctx)
      .flatMap((b) => b.render(80))
      .flatMap((l) => l.spans.map((s) => s.text))
      .join("");
    expect(widgetText).toContain("[~] 1: Check");

    const customReq = {
      id: "q_1",
      uiKind: "research.confirm",
      assistantEntryId: "e_1",
      toolCallId: "tc_1",
      toolName: "confirm_step",
      payload: { prompt: "Proceed with scan?" },
    };
    const interactionText = registry
      .resolveInteractionLines(customReq, snap.protocol, snap.traits, 80, palette)
      .flatMap((l) => l.spans.map((s) => s.text))
      .join("\n");
    expect(interactionText).toContain("CONFIRM:Proceed with scan?");
    expect(registry.resolveInteractionResponse(customReq, snap.protocol, snap.traits, "yes")).toEqual({
      approved: true,
    });

    const genericText = registry
      .resolveInteractionLines(
        {
          id: "q_2",
          uiKind: "unknown.prompt",
          assistantEntryId: "e_1",
          toolCallId: "tc_2",
          toolName: "ask",
          payload: { msg: "hi" },
        },
        snap.protocol,
        snap.traits,
        80,
        palette,
      )
      .flatMap((l) => l.spans.map((s) => s.text))
      .join("\n");
    expect(genericText).toContain("[unknown.prompt]");
  });
});
