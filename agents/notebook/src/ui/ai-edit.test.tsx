// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { fireEvent, render, screen, act, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostContext } from "@duya/ui";
import { computeInlineDiff, renderInlineDiffBlock } from "./inline-diff.js";
import { aiEditExtension, openAiEdit, setAiEditReview, startAiEditLoading } from "./ai-edit-widget.js";
import { NotebookView } from "./index.js";
import type { SelectionEditEvent, SelectionEditResult } from "../protocol.js";

const mounted: EditorView[] = [];
afterEach(() => {
  while (mounted.length) {
    const view = mounted.pop()!;
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
});

describe("inline diff renderer", () => {
  it("keeps unchanged text and renders deleted raw LaTeX alongside blue KaTeX output", () => {
    const before = "1. 安全锚点分支（吃 \\$q_j^{(0)}\\$）:";
    const after = "1. 安全锚点分支（吃 $q_j^{(0)}$）:";
    const ops = computeInlineDiff(before, after);
    expect(ops.some(op => op.type === "equal" && op.text.includes("安全锚点分支"))).toBe(true);
    expect(ops.some(op => op.type === "delete" && op.text.includes("\\$q_j^{(0)}\\$"))).toBe(true);
    expect(ops.some(op => op.type === "insert" && op.text.includes("$q_j^{(0)}$"))).toBe(true);

    const dom = renderInlineDiffBlock(document, ops, true);
    expect(dom.querySelector("del")?.textContent).toBe("\\$q_j^{(0)}\\$");
    expect(dom.querySelector(".katex")).not.toBeNull();
  });

  it("renders a graceful invalid formula chip instead of throwing", () => {
    const ops = computeInlineDiff("原公式", "$$\\badcommand{$$");
    const dom = renderInlineDiffBlock(document, ops, true);
    expect(dom.textContent).toContain("无效的公式");
  });
});

describe("aiEditExtension state machine", () => {
  it("transitions input -> loading -> review -> accept/undo and reject", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const onSubmit = vi.fn();
    const onCancelLoading = vi.fn();
    const initial = "前文\n1. 安全锚点（\\$q_j^{(0)}\\$）\n2. 修正分支（\\$q_j^{(3)}\\$）\n后文";
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initial,
        extensions: [history(), aiEditExtension({ zh: true, onSubmit, onCancelLoading })],
      }),
    });
    mounted.push(view);

    const from = initial.indexOf("1.");
    const to = initial.indexOf("\n后文");
    const selected = initial.slice(from, to);

    openAiEdit(view, from, to);
    const input = within(view.dom).getByRole("textbox", { name: "编辑指令" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "把$里的改成公式" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith(from, to, selected, "把$里的改成公式");

    startAiEditLoading(view, from, to, selected, "把$里的改成公式", "req-1");
    expect(within(view.dom).getByRole("status", { name: "AI 正在处理" })).toHaveTextContent("正在工作...");

    const replacement = "1. 安全锚点（$q_j^{(0)}$）\n2. 修正分支（$q_j^{(3)}$）";
    setAiEditReview(view, "req-1", replacement, "已将选中内容中的转义美元符号格式改为公式。");

    const reviewBar = within(view.dom).getByRole("group", { name: "AI 编辑确认" });
    expect(reviewBar).toHaveTextContent("已将选中内容中的转义美元符号格式改为公式。");
    expect(view.state.doc.toString()).toBe(initial);
    expect(view.dom.querySelectorAll("del").length).toBeGreaterThanOrEqual(2);
    expect(view.dom.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(2);

    // Accept applies the replacement as a single undoable transaction
    fireEvent.click(within(reviewBar).getByRole("button", { name: "接受" }));
    expect(view.state.doc.toString()).toBe(initial.replace(selected, replacement));
    expect(within(view.dom).queryByRole("group", { name: "AI 编辑确认" })).toBeNull();

    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(initial);

    // Reject leaves the document untouched
    openAiEdit(view, from, to);
    startAiEditLoading(view, from, to, selected, "把$里的改成公式", "req-2");
    setAiEditReview(view, "req-2", replacement, "测试撤销");
    fireEvent.click(within(view.dom).getByRole("button", { name: "撤销" }));
    expect(view.state.doc.toString()).toBe(initial);
  });
});

describe("NotebookView selection AI edit flow", () => {
  it("opens vertical selection popover on multi-line selection and completes full AI edit flow", async () => {
    localStorage.clear();
    const sent: unknown[] = [];
    let notify = () => {};
    let selectionEditResults: SelectionEditResult[] = [];
    const host: HostContext = {
      sessions: {
        withPresentation: () => ({
          listSessionSummaries: async () => [],
          createSession: async () => ({ actor_id: "notebook" }),
          openSession: async () => ({
            close: async () => {},
            send: async (value: unknown) => { sent.push(value); },
            store: {
              getSnapshot: () => ({ auditResults: [], selectionEditResults }),
              subscribe: (cb: () => void) => { notify = cb; return () => {}; },
            },
          }),
        }),
      } as unknown as HostContext["sessions"],
      bridge: { openExternal: vi.fn() },
      locale: "zh-CN",
      theme: "light",
      canCreateLocalSessions: true,
      config: {
        models: async () => ({ profiles: [{ id: "notebook", modelId: "Writer", providerId: "example" }], accounts: [] }),
        saveModel: vi.fn(),
      },
      notify: vi.fn(),
    };

    const { container, unmount } = render(<NotebookView host={host} />);
    try {
      await waitFor(() => expect(screen.getByRole("button", { name: "页边建议" })).toBeVisible());
      const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
      const source = "1. 第一行 \\$a_1\\$\n2. 第二行 \\$b_2\\$";
      await act(async () => {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: source },
          selection: { anchor: 0, head: source.length },
        });
      });

      const editTrigger = await screen.findByRole("button", { name: "使用 AI 编辑" });
      fireEvent.click(editTrigger);

      const input = await screen.findByRole("textbox", { name: "编辑指令" });
      fireEvent.change(input, { target: { value: "把$里的改成公式" } });
      fireEvent.click(screen.getByRole("button", { name: "提交 AI 编辑" }));

      await waitFor(() => expect(sent.some(item => (item as SelectionEditEvent).type === "editor.selection_edit")).toBe(true));
      const req = sent.find(item => (item as SelectionEditEvent).type === "editor.selection_edit") as SelectionEditEvent;
      expect(req.selected_text).toBe(source);
      expect(req.instruction).toBe("把$里的改成公式");

      expect(screen.getByRole("status", { name: "AI 正在处理" })).toHaveTextContent("正在工作...");

      const replacement = "1. 第一行 $a_1$\n2. 第二行 $b_2$";
      await act(async () => {
        selectionEditResults = [{
          request_id: req.request_id,
          replacement,
          summary: "已将选中内容中的转义美元符号格式改为公式。",
        }];
        notify();
      });

      const review = await screen.findByRole("group", { name: "AI 编辑确认" });
      expect(review).toHaveTextContent("已将选中内容中的转义美元符号格式改为公式。");
      expect(view.state.doc.toString()).toBe(source);

      fireEvent.click(within(review).getByRole("button", { name: "接受" }));
      expect(view.state.doc.toString()).toBe(replacement);
    } finally {
      unmount();
    }
  });
});
