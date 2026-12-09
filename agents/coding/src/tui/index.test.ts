import { describe, expect, it } from "vitest";
import { DARK_PALETTE, stripAnsi, type RendererRegistration, type TuiRenderContext } from "@duya/tui";
import { CODING_PROTOCOL_ID, CODING_QUESTION_UI_KIND, CODING_TRAITS } from "../protocol.js";
import { CODING_MODEL_CONTEXT_ENTRY_KINDS } from "../wire/model-context.js";
import { createCodingTuiExtension } from "./index.js";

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
  it("suppresses durable model audit Entries in normal conversation mode", () => {
    const { renderers } = collectRegistrations();
    for (const kind of CODING_MODEL_CONTEXT_ENTRY_KINDS) {
      const renderer = renderers.find(entry => entry.entryKind === kind);
      expect(renderer?.renderEntry?.({
        kind, entry_id: "audit", actor_id: "actor", entry_seq: 1, parent_id: null, created_at_ms: 1,
        data: { content: "Diagnostics only" },
      }, makeCtx())).toEqual([]);
    }
  });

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

it("renders task start, wait and structured result with the full child switch target", () => {
  const { renderers } = collectRegistrations();
  const calls = renderers.find(r => r.renderToolCall);
  const results = renderers.find(r => r.renderToolResult);
  const actorId = "actor_0123456789abcdef0123456789abcdef";
  const text = (blocks: ReturnType<NonNullable<RendererRegistration["renderToolResult"]>> | undefined) =>
    stripAnsi((blocks ?? []).flatMap(b => b.render(100)).map(line => line.spans.map(span => span.text).join("")).join("\n"));
  const started = text(results?.renderToolResult?.({
    kind: "conversation.tool_result", toolCallId: "start", toolName: "spawn_agent", ok: true,
    output: { child_actor_id: actorId, role: "explorer", mode: "reusable", name:"Picker review", taskBrief:"Check MCP selection" },
  }, makeCtx()));
  expect(started).toContain("Picker review · Reusable · Started · Check MCP selection");
  expect(started).toContain(`/switch ${actorId}`);
  expect(text(calls?.renderToolCall?.("wait_agent", { targets: [{}] }, makeCtx()))).toContain("Waiting for 1 task");
  const done = text(results?.renderToolResult?.({
    kind: "conversation.tool_result", toolCallId: "wait", toolName: "wait_agent", ok: true,
    output: { results: [{ child_actor_id: actorId, task_id: "task", name:"Picker review",
      status: "completed", summary: "Done with scan", verification: ["Checked main.ts"], open_questions: ["Coverage?"] }] },
  }, makeCtx()));
  expect(done).toContain("From Picker review · Done · Done with scan");
  expect(done).toContain("Verification: Checked main.ts");
  expect(done).toContain("Open questions: Coverage?");
  expect(done).toContain(`/switch ${actorId}`);
});
