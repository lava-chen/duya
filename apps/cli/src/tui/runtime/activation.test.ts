import { describe, expect, it } from "vitest";
import { createInitialProjection } from "@duya/agent-coding/presentation";
import { timelineBlocks } from "../rendering/styled-timeline.js";
import type { TuiExtension } from "../extensions/types.js";
import { activateTui, DEFAULT_TUI_SHELL_ID } from "./activation.js";

function assistantTextProjection(text: string) {
  const snap = createInitialProjection("actor_1", "duya.chat/v1", "ACTIVE", [
    "duya.conversation/v1",
  ]);
  snap.entries = [
    {
      actor_id: "actor_1",
      entry_id: "e_1",
      entry_seq: 1,
      parent_id: null,
      kind: "conversation.assistant_turn",
      data: {
        kind: "conversation.assistant_turn",
        sourceCallId: "c1",
        modelProfile: "default",
        content: [{ type: "text", text }],
        stopReason: "end_turn",
      },
      created_at_ms: 100,
    },
  ];
  return snap;
}

function flattenBlockText(
  blocks: ReturnType<typeof timelineBlocks>,
  width = 80,
): string {
  return blocks
    .flatMap((b) => b.render(width))
    .map((line) => line.spans.map((s) => s.text).join(""))
    .join("\n");
}

describe("activateTui & service-slot pluginization", () => {
  it("resolves default session shell, built-in markdown service, and terminal image renderer", () => {
    const activated = activateTui({
      capabilities: { images: "kitty", hyperlinks: true },
    });

    expect(activated.shell?.id).toBe(DEFAULT_TUI_SHELL_ID);
    expect(activated.imageRenderer?.id).toBe("builtin.image-terminal");
    const markdown = activated.registry.resolveMarkdownService({
      bindingId: activated.markdownBinding,
    });
    expect(markdown.id).toBe("builtin.marked");
    expect(markdown.themeTokens?.(false)).toBeDefined();
  });

  it("switches markdown renderer via plan.bindings.markdown", () => {
    const customMarkdownExt: TuiExtension = {
      name: "ext.custom-md",
      register(api) {
        api.registerMarkdownRenderer?.({
          id: "ext.uppercase-md",
          render: (source) => [{ spans: [{ text: `CUSTOM_MD:${source.toUpperCase()}` }] }],
          themeTokens: () => ({ heading: 196 }),
        });
      },
    };

    const activated = activateTui({
      plan: { bindings: { markdown: "ext.uppercase-md" } },
      extraExtensions: [customMarkdownExt],
      capabilities: { images: null, hyperlinks: false },
    });

    const markdown = activated.registry.resolveMarkdownService({
      bindingId: activated.markdownBinding,
    });
    expect(markdown.id).toBe("ext.uppercase-md");
    expect(markdown.themeTokens?.(false)).toEqual({ heading: 196 });

    const snap = assistantTextProjection("hello **world**");
    const rendered = flattenBlockText(
      timelineBlocks(snap, "dark", false, markdown, 0, {}, activated.registry, 80),
    );
    expect(rendered).toContain("CUSTOM_MD:HELLO **WORLD**");
  });

  it("falls back to plain-text markdown service when no markdown extension is registered", () => {
    const conversationOnly: TuiExtension = {
      name: "test.conv",
      register(api) {
        api.registerRenderer({
          id: "test.conv.entry",
          tier: "trait",
          trait: "duya.conversation/v1",
          entryKind: "conversation.assistant_turn",
          renderEntry: (entry, ctx) =>
            ctx.markdown.blocks(
              (entry.data as { content: Array<{ text: string }> }).content[0].text,
              { width: ctx.cols, blockId: entry.entry_id },
            ),
        });
      },
    };

    const activated = activateTui({
      includeBuiltins: false,
      extraExtensions: [conversationOnly],
      capabilities: { images: null, hyperlinks: false },
    });

    const markdown = activated.registry.resolveMarkdownService();
    expect(markdown.id).toBe("builtin.plaintext-fallback");
    const snap = assistantTextProjection("# Heading\n**bold**");
    const rendered = flattenBlockText(
      timelineBlocks(snap, "dark", false, markdown, 0, {}, activated.registry, 80),
    );
    expect(rendered).toContain("# Heading");
    expect(rendered).toContain("**bold**");
  });

  it("applies custom CodeFenceRendererRegistration for matching languages while keeping others intact", () => {
    const mermaidExt: TuiExtension = {
      name: "ext.mermaid-fence",
      register(api) {
        api.registerCodeFenceRenderer?.({
          id: "ext.mermaid",
          languages: ["mermaid"],
          render: (lang, code) => [
            { spans: [{ text: `[diagram:${lang}] ${code.trim()}` }] },
          ],
        });
      },
    };

    const activated = activateTui({
      extraExtensions: [mermaidExt],
      capabilities: { images: null, hyperlinks: false },
    });
    const markdown = activated.registry.resolveMarkdownService();
    const snap = assistantTextProjection(
      "```mermaid\ngraph TD;\n```\n\n```ts\nconst x = 1;\n```",
    );
    const rendered = flattenBlockText(
      timelineBlocks(snap, "dark", false, markdown, 0, {}, activated.registry, 80),
    );

    expect(rendered).toContain("[diagram:mermaid] graph TD;");
    expect(rendered).toContain("const x = 1;");
  });

  it("dispatches links through priority chain and falls back when image overlay is unsupported", async () => {
    const calls: string[] = [];
    const customLinkExt: TuiExtension = {
      name: "ext.custom-links",
      register(api) {
        api.registerLinkHandler?.({
          id: "ext.intercept-https",
          priority: 50,
          match: (target) => target.kind === "web" && target.href.startsWith("https://special.local"),
          handle: (target) => {
            calls.push(`custom:${target.href}`);
            return true;
          },
        });
        api.registerLinkHandler?.({
          id: "ext.test-fallback",
          priority: 5,
          match: () => true,
          handle: (target) => {
            calls.push(`fallback:${target.href}`);
            return true;
          },
        });
      },
    };

    const activated = activateTui({
      extraExtensions: [customLinkExt],
      capabilities: { images: null, hyperlinks: false },
    });

    await activated.registry.handleLink(
      { kind: "web", href: "https://special.local/doc" },
      { id: "link", capabilities: { images: null, hyperlinks: false }, showImageOverlay: () => false },
    );
    await activated.registry.handleLink(
      { kind: "file", path: "/tmp/pic.png", href: "file:///tmp/pic.png" },
      { id: "image", capabilities: { images: null, hyperlinks: false }, showImageOverlay: () => false },
    );

    expect(calls).toEqual([
      "custom:https://special.local/doc",
      "fallback:file:///tmp/pic.png",
    ]);
  });

  it("negotiates ImageRendererRegistration by terminal capabilities and supports custom shell activation", () => {
    const customShellExt: TuiExtension = {
      name: "ext.shells",
      register(api) {
        api.registerImageRenderer?.({
          id: "ext.ascii-image",
          priority: -10,
          isSupported: () => true,
          createOverlay: (target) => ({
            target,
            render: (width, height, theme) => ({
              frame: { width, height, theme, lines: [{ spans: [{ text: "ASCII_IMAGE" }] }] },
            }),
            close: () => "",
          }),
        });
        api.registerShell?.({
          id: "ext.minimal-chat",
          name: "Minimal Chat",
          create: () => ({
            theme: {},
            init: async () => {},
            subscribe: () => () => {},
            getView: () => "session",
            isOverlayView: () => false,
            renderSession: () => ({ lines: [], history: [] }),
            renderOverlay: () => [],
            handleKey: () => {},
            insertText: () => {},
            handleWheel: () => {},
            handleClick: () => {},
            showNotice: () => {},
            dispose: async () => {},
          }),
        });
      },
    };

    const withoutGraphics = activateTui({
      plan: { activeShell: "ext.minimal-chat" },
      extraExtensions: [customShellExt],
      capabilities: { images: null, hyperlinks: false },
    });
    expect(withoutGraphics.shell?.id).toBe("ext.minimal-chat");
    expect(withoutGraphics.imageRenderer?.id).toBe("ext.ascii-image");

    const withKitty = activateTui({
      extraExtensions: [customShellExt],
      capabilities: { images: "kitty", hyperlinks: true },
    });
    expect(withKitty.shell?.id).toBe(DEFAULT_TUI_SHELL_ID);
    expect(withKitty.imageRenderer?.id).toBe("builtin.image-terminal");
  });
});
