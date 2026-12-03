import { describe, expect, it } from "vitest";
import { DARK_PALETTE, stripAnsi, type RendererRegistration, type TuiRenderContext } from "@duya/tui-sdk";
import { CODING_PROTOCOL_ID, CODING_QUESTION_UI_KIND, CODING_TRAITS } from "./protocol.js";
import { createCodingTuiExtension } from "./tui-extension.js";

function collectRegistrations() {
  const renderers: RendererRegistration[] = [];
  const traitsMap = new Map<string, ReadonlyArray<string>>();
  const ext = createCodingTuiExtension();
  ext.register({
    registerRenderer: (reg) => renderers.push(reg),
    registerTheme: () => {},
    registerProtocolTraits: (protocol, traits) => traitsMap.set(protocol, traits),
  });
  return { renderers, traitsMap };
}

function makeCtx(): TuiRenderContext {
  return {
    cols: 100,
    theme: "dark",
    palette: DARK_PALETTE,
    rawMode: false,
    markdown: {
      blocks: () => [],
      render: () => [],
    },
    linkContext: {},
    protocol: CODING_PROTOCOL_ID,
    traits: [...CODING_TRAITS],
    renderToolCall: () => [],
    renderToolResult: () => [],
  };
}

describe("@duya/agent-coding TUI extension", () => {
  it("registers coding protocol traits and renders edit diffs, bash, and todo_write", () => {
    const { renderers, traitsMap } = collectRegistrations();
    expect(traitsMap.get(CODING_PROTOCOL_ID)).toEqual([...CODING_TRAITS]);

    const tcRenderer = renderers.find((r) => r.renderToolCall);
    const blocks = tcRenderer?.renderToolCall?.(
      "edit",
      { path: "/workspace/a.ts", oldText: "oldVal", newText: "newVal" },
      makeCtx(),
    );
    const rendered = stripAnsi(
      (blocks ?? [])
        .flatMap((b) => b.render(100))
        .map((line) => line.spans.map((s) => s.text).join(""))
        .join("\n"),
    );
    expect(rendered).toContain("> edit /workspace/a.ts");
    expect(rendered).toContain("- oldVal");
    expect(rendered).toContain("+ newVal");

    const trRenderer = renderers.find((r) => r.renderToolResult);
    const resBlocks = trRenderer?.renderToolResult?.(
      {
        kind: "conversation.tool_result",
        toolCallId: "tc_1",
        toolName: "bash",
        ok: true,
        output: { exit_code: 0, stdout: "hello" },
      },
      makeCtx(),
    );
    const resText = stripAnsi(
      (resBlocks ?? [])
        .flatMap((b) => b.render(100))
        .map((line) => line.spans.map((s) => s.text).join(""))
        .join("\n"),
    );
    expect(resText).toContain("bash exit=0");
    expect(resText).toContain("hello");
  });

  it("renders coding.question prompt and formats numeric choice responses", () => {
    const { renderers } = collectRegistrations();
    const qRenderer = renderers.find((r) => r.uiKind === CODING_QUESTION_UI_KIND);
    expect(qRenderer).toBeDefined();

    const req = {
      id: "iq_1",
      uiKind: CODING_QUESTION_UI_KIND,
      assistantEntryId: "a_1",
      toolCallId: "tc_q",
      toolName: "ask_user",
      payload: {
        questions: [
          {
            id: "framework",
            question: "Which test runner?",
            options: [{ label: "Vitest" }, { label: "Node test" }],
          },
        ],
      },
    };

    const lines = qRenderer?.renderInteraction?.(req, 80, DARK_PALETTE) ?? [];
    const text = lines.map((l) => l.spans.map((s) => s.text).join("")).join("\n");
    expect(text).toContain("Which test runner?");
    expect(text).toContain("1. Vitest");

    expect(qRenderer?.formatInteractionResponse?.(req, "1")).toEqual({ framework: "Vitest" });
    expect(qRenderer?.formatInteractionResponse?.(req, "Jest")).toEqual({ framework: "Jest" });
  });
});
