// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import type { HostContext } from "@duya/ui";
import { NotebookView } from "./index.js";
import { NotebookSettings } from "./notebook-settings.js";
import { applyGardenerPatchToView, createHotColdZonePlugin, shimmerField } from "./cm-live-preview.js";
import type { NeuralAuditEvent, NeuralAuditResult, GardenerPatch } from "../protocol.js";
for (const [method, open] of [["showModal", true], ["close", false]] as const) {
  if (!HTMLDialogElement.prototype[method]) Object.defineProperty(HTMLDialogElement.prototype, method, {
    configurable: true, value(this: HTMLDialogElement) { this.open = open; },
  });
}


function createMockHost(): HostContext {
  return {
    sessions: {
      withPresentation: () => ({
        listSessionSummaries: async () => [],
        openSession: vi.fn(),
        createSession: vi.fn(),
      }),
    } as unknown as HostContext["sessions"],
    bridge: {
      openExternal: vi.fn(),
    },
    locale: "zh-CN",
    theme: "light",
    canCreateLocalSessions: false,
    config: { models: async () => ({ profiles: [{ id: "notebook", modelId: "Writer", providerId: "example" }], accounts: [] }),
      saveModel: vi.fn() },
    notify: vi.fn(),
  };
}

async function typeAndEnter(view: EditorView, input: string): Promise<void> {
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: input }, selection: { anchor: input.length } });
    view.dispatch({ changes: { from: input.length, insert: "\n" }, selection: { anchor: input.length + 1 } });
  });
}

describe("NotebookView UI & CodeMirror harness", () => {
  it("renders Obsidian-like vault, single-paper canvas, ambient indicator, and CodeMirror editor", () => {
    const { container, unmount } = render(<NotebookView host={createMockHost()} />);
    expect(screen.getByLabelText("笔记库")).toBeTruthy();
    expect(screen.getByLabelText("笔记标题")).toBeTruthy();
    expect(screen.getByText("就绪")).toBeTruthy();
    expect(container.querySelector(".cm-editor")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("新建笔记"));
    const titleInput = screen.getByLabelText("笔记标题") as HTMLInputElement;
    expect(titleInput.value).toBe("未命名笔记");
    unmount();
  });

  it("mounts the vault in the host sidebar when one is provided", () => {
    const sidebarMount = document.createElement("div");
    const host = createMockHost();
    const hostWithSidebar = { ...host, sidebar: { mount: sidebarMount, reportNavigation: vi.fn() } };
    const { container, unmount } = render(<NotebookView host={hostWithSidebar} />);

    expect(screen.queryByRole("button", { name: "切换笔记列表" })).toBeNull();
    expect(sidebarMount.querySelector('[aria-label="笔记库"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="笔记库"]')).toBeNull();
    expect(container.querySelector(".cm-editor")).toBeTruthy();
    unmount();
    expect(sidebarMount.childElementCount).toBe(0);
  });

  it("does not rewrite the document or contact a model when AI is off", async () => {
    localStorage.clear();
    const list = vi.fn(async () => []);
    const host = createMockHost();
    const { container, unmount } = render(<NotebookView host={{ ...host, sessions: {
      withPresentation: () => ({ listSessionSummaries: list }),
    } as unknown as HostContext["sessions"] }} />);
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    await typeAndEnter(view, "调用API进行文本处理");
    expect(view.state.doc.toString()).toBe("调用API进行文本处理\n");
    expect(list).not.toHaveBeenCalled();
    unmount();
  });

  it("automatically starts AI without sending on open and cancels review when disabled in settings", async () => {
    localStorage.clear();
    const listSessionSummaries = vi.fn(async () => []);
    const createSession = vi.fn(async () => ({ actor_id: "notebook" }));
    const send = vi.fn(async (_message: unknown) => {});
    const openSession = vi.fn(async () => ({ send, close: async () => {}, store: { subscribe: () => () => {} } }));
    const host = createMockHost();
    const { container, unmount } = render(<NotebookView host={{ ...host, canCreateLocalSessions: true, sessions: {
      withPresentation: () => ({ listSessionSummaries, createSession, openSession }),
    } as unknown as HostContext["sessions"] }} />);
    expect(screen.queryByRole("button", { name: "启用 AI" })).toBeNull();
    await waitFor(() => expect(openSession).toHaveBeenCalledWith("notebook"));
    expect(send).not.toHaveBeenCalled();
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    await typeAndEnter(view, "调用API进行文本处理");
    await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "editor.audit", tier: "fast",
      snapshot: "调用API进行文本处理\n", rev: 2, line: 1 })), { timeout: 1500 });
    const sent = send.mock.calls[0][0] as NeuralAuditEvent;
    const settings = render(<NotebookSettings host={{ ...host, canCreateLocalSessions: true }} />);
    fireEvent.click(screen.getByRole("switch", { name: "AI 写作辅助" }));
    expect(send).toHaveBeenCalledWith({ type: "editor.cancel_audit", request_id: sent.request_id });
    settings.unmount();
    unmount();
  });

  it("waits for a whole Markdown paragraph, then reviews it even while typing into the next block", async () => {
    localStorage.clear();
    const send = vi.fn(async (_message: unknown) => {});
    let notify = () => {};
    let results: NeuralAuditResult[] = [];
    const host = createMockHost();
    const { container, unmount } = render(<NotebookView host={{ ...host, canCreateLocalSessions: true, sessions: {
      withPresentation: () => ({ listSessionSummaries: async () => [], createSession: async () => ({ actor_id: "notebook" }),
        openSession: async () => ({ send, close: async () => {}, store: {
          getSnapshot: () => ({ auditResults: results }), subscribe: (listener: () => void) => { notify = listener; return () => {}; },
        } }),
      }),
    } as unknown as HostContext["sessions"] }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "页边建议" })).toBeTruthy());

    const editor = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const prose = "开始讲解\nUse x^2 here";
    await act(async () => {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: prose }, selection: { anchor: prose.length } });
      editor.dispatch({ selection: { anchor: 1 } }); // Move across a physical line, but not out of the block.
      await new Promise(resolve => setTimeout(resolve, 1300));
    });
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      editor.dispatch({ selection: { anchor: prose.length } });
      editor.dispatch({ changes: { from: prose.length, insert: "\n\n" }, selection: { anchor: prose.length + 2 } });
    });
    await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "editor.audit", tier: "fast",
      line: 1, line_end: 2 })), { timeout: 1600 });
    await waitFor(() => expect(send).toHaveBeenCalled());
    const event = send.mock.calls[0][0] as NeuralAuditEvent;
    await act(async () => {
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: "新的段落" }, selection: { anchor: editor.state.doc.length + 4 } });
      results = [{ request_id: event.request_id, suggestions: [], patch: { patch_id: "mock",
        doc_id: event.doc_id, base_rev: event.rev, block_id: "line-1", tier: "L1_SILENT",
        edits: [{ from_offset: prose.indexOf("x^2"), to_offset: prose.indexOf("x^2") + "x^2".length,
          expected_text: "x^2", replacement: "$x^2$", category: "latex" }],
      } }];
      notify();
    });
    expect(editor.state.doc.toString()).toBe("开始讲解\nUse x^2 here\n\n新的段落");
    fireEvent.click(await screen.findByRole("button", { name: "应用" }));
    expect(editor.state.doc.toString()).toBe("开始讲解\nUse $x^2$ here\n\n新的段落");
    expect(editor.state.doc.lineAt(editor.state.selection.main.head).text).toBe("新的段落");
    unmount();
  });

  it("does not drop a cold paragraph when typing resumes before its settle timer", () => {
    vi.useFakeTimers();
    const onBlockSettled = vi.fn();
    const editor = new EditorView({ state: EditorState.create({
      doc: "First\n\nSecond",
      extensions: [createHotColdZonePlugin({
        onRevisionChange() {}, onBlockSettled, onDocIdle() {}, onCursorEnterBlock() {},
      })],
    }) });
    try {
      editor.dispatch({ changes: { from: 5, insert: " paragraph" }, selection: { anchor: 15 } });
      editor.dispatch({ selection: { anchor: editor.state.doc.length } });
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: " paragraph" },
        selection: { anchor: editor.state.doc.length + 10 } });
      vi.advanceTimersByTime(1250);
      expect(onBlockSettled).toHaveBeenCalledTimes(1);
      expect(onBlockSettled).toHaveBeenCalledWith(expect.objectContaining({ targetText: "First paragraph", firstLine: 1 }));
    } finally {
      editor.destroy();
      vi.useRealTimers();
    }
  });

  it("uses Enter to split a prose paragraph, Shift+Enter for a soft break, and leaves fenced code alone", () => {
    localStorage.clear();
    const { container, unmount } = render(<NotebookView host={createMockHost()} />);
    const editor = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const reset = (source: string, anchor: number) => {
      act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: source }, selection: { anchor } }));
    };
    reset("a short paragraph", 7);
    fireEvent.keyDown(editor.contentDOM, { key: "Enter", code: "Enter" });
    expect(editor.state.doc.toString()).toBe("a short\n\n paragraph");
    reset("a short paragraph", 7);
    fireEvent.keyDown(editor.contentDOM, { key: "Enter", code: "Enter", shiftKey: true });
    expect(editor.state.doc.toString()).toBe("a short\n paragraph");
    reset("```js\nconst x = 1;\n```", 18);
    fireEvent.keyDown(editor.contentDOM, { key: "Enter", code: "Enter" });
    expect(editor.state.doc.toString()).toBe("```js\nconst x = 1;\n\n```");
    unmount();
  });

  it("enforces Hot Zone isolation and Split Undo Stack on AI patches", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const state = EditorState.create({
      doc: "第一段内容\n第二段正在输入",
      selection: { anchor: 10 }, // Cursor on line 2 ("第二段正在输入")
      extensions: [history(), shimmerField],
    });
    const view = new EditorView({ state, parent });

    // User types at the end of line 2 (recorded in user undo history)
    view.dispatch({
      changes: { from: view.state.doc.length, to: view.state.doc.length, insert: "中" },
    });
    expect(view.state.doc.toString()).toBe("第一段内容\n第二段正在输入中");

    // 1. Hot Zone rejection: patch targeting line 2 (active cursor) must be rejected
    const hotPatch: GardenerPatch = {
      patch_id: "hot-1",
      doc_id: "doc.md",
      base_rev: 0,
      block_id: "line-2",
      tier: "L1_SILENT",
      edits: [
        {
          from_offset: 0,
          to_offset: 3,
          expected_text: "第二段",
          replacement: "第 2 段",
          category: "punctuation",
        },
      ],
    };
    const hotRes = applyGardenerPatchToView({
      view,
      patch: hotPatch,
      blockStartAtBaseRev: 6,
      revHistory: [],
      userLockedBlocks: new Set(),
    });
    expect(hotRes.applied).toBe(false);

    // 2. Cold Zone apply: patch targeting line 1 succeeds with Split Undo Stack
    const coldPatch: GardenerPatch = {
      patch_id: "cold-1",
      doc_id: "doc.md",
      base_rev: 0,
      block_id: "line-1",
      tier: "L1_SILENT",
      edits: [
        {
          from_offset: 0,
          to_offset: 5,
          expected_text: "第一段内容",
          replacement: "第 1 段内容",
          category: "punctuation",
        },
      ],
    };
    const coldRes = applyGardenerPatchToView({
      view,
      patch: coldPatch,
      blockStartAtBaseRev: 0,
      revHistory: [],
      userLockedBlocks: new Set(),
    });
    expect(coldRes.applied).toBe(true);
    expect(view.state.doc.toString()).toBe("第 1 段内容\n第二段正在输入中");

    // 3. Ctrl+Z (undo) only reverts user typing ("中"), NOT the AI gardener patch!
    undo(view);
    expect(view.state.doc.toString()).toBe("第 1 段内容\n第二段正在输入");

    view.destroy();
    parent.remove();
  });
});

it.each(["accept", "dismiss", "stale"] as const)("reviews the checkpoint delta and handles an inline rewrite: %s", async (action) => {
  localStorage.clear();
  const requests: NeuralAuditEvent[] = [];
  let notify = () => {};
  let results: NeuralAuditResult[] = [];
  const host = createMockHost();
  const { container, unmount } = render(<NotebookView host={{ ...host, canCreateLocalSessions: true, sessions: {
    withPresentation: () => ({
      listSessionSummaries: async () => [], createSession: async () => ({ actor_id: "notebook" }),
      openSession: async () => ({ close: async () => {}, send: async (value: NeuralAuditEvent) => {
        if (value.type === "editor.audit") requests.push(value);
      }, store: { getSnapshot: () => ({ auditResults: results }),
        subscribe: (callback: () => void) => { notify = callback; return () => {}; },
      } }),
    }),
  } as unknown as HostContext["sessions"] }} />);
  try {
    await waitFor(() => expect(screen.getByRole("button", { name: "页边建议" })).toBeVisible());
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const initial = "现在先说明取舍。";
    const added = "这个流程其实可以少做几步。";
    const rewritten = "这一流程可以省掉几步操作。";
    const type = async (from: number, to: number, insert: string) => act(async () => {
      view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
    });
    await type(0, view.state.doc.length, initial);
    await waitFor(() => expect(requests).toHaveLength(1), { timeout: 2500 });
    await act(async () => {
      results = [{ request_id: requests[0].request_id, suggestions: [] }];
      notify();
    });
    await type(initial.length, initial.length, added);
    await waitFor(() => expect(requests).toHaveLength(2), { timeout: 2500 });
    const event = requests[1];
    expect(event).toMatchObject({ changed_text: added, removed_text: "", change_from: initial.length });
    const patch = { patch_id: "rewrite-1", doc_id: event.doc_id, base_rev: event.rev, block_id: "line-1",
      tier: "L2_MARGIN" as const, edits: [{ from_offset: initial.length, to_offset: initial.length + added.length,
        expected_text: added, replacement: rewritten, category: "expression" as const }] };
    await act(async () => {
      results = [{ request_id: event.request_id, suggestions: [{ suggestion_id: "rewrite-1", doc_id: event.doc_id,
        base_rev: event.rev, block_id: "line-1", line_number: 1, anchor: initial + added,
        title: added, note: rewritten, category: "expression", patch }] }];
      notify();
    });
    expect(view.state.doc.toString()).toBe(initial + added);
    const rewrite = await screen.findByRole("group", { name: "行内改写建议" });
    expect(view.dom).toContainElement(rewrite);
    expect(rewrite).toHaveTextContent(rewritten);
    expect(screen.getByRole("button", { name: "页边建议" })).toHaveAttribute("aria-expanded", "false");
    const apply = screen.getByRole("button", { name: "应用" });
    if (action === "stale") {
      await type(initial.length, initial.length + 1, "旧");
      expect(screen.queryByRole("group", { name: "行内改写建议" })).not.toBeInTheDocument();
      // Even a previously captured button cannot apply the old span.
      fireEvent.click(apply);
      expect(view.state.doc.toString()).toBe(initial + "旧" + added.slice(1));
      return;
    }
    if (action === "dismiss") {
      fireEvent.click(screen.getByRole("button", { name: "忽略" }));
      expect(view.state.doc.toString()).toBe(initial + added);
      expect(screen.queryByRole("group", { name: "行内改写建议" })).not.toBeInTheDocument();
      return;
    }
    fireEvent.click(apply);
    expect(view.state.doc.toString()).toBe(initial + rewritten);
    expect(screen.queryByRole("group", { name: "行内改写建议" })).not.toBeInTheDocument();
    await act(async () => { expect(undo(view)).toBe(true); });
    expect(view.state.doc.toString()).toBe(initial + added);
  } finally { unmount(); }
});

it("shows explicit full-review replacements in the document without applying them", async () => {
  localStorage.clear();
  let notify = () => {};
  let results: NeuralAuditResult[] = [];
  const send = vi.fn(async (_message: unknown) => {});
  const host = createMockHost();
  const { container, unmount } = render(<NotebookView host={{ ...host, canCreateLocalSessions: true, sessions: {
    withPresentation: () => ({ listSessionSummaries: async () => [], createSession: async () => ({ actor_id: "notebook" }),
      openSession: async () => ({ send, close: async () => {}, store: { getSnapshot: () => ({ auditResults: results }),
        subscribe: (callback: () => void) => { notify = callback; return () => {}; },
      } }),
    }),
  } as unknown as HostContext["sessions"] }} />);
  try {
    await waitFor(() => expect(screen.getByRole("button", { name: "页边建议" })).toBeVisible());
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const duplicate = "不要重复写这一段内容";
    const original = `${duplicate}\n\n${duplicate}`;
    await act(async () => { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: original } }); });
    fireEvent.click(screen.getByRole("button", { name: "页边建议" }));
    fireEvent.click(screen.getByRole("button", { name: "检查全文" }));
    await waitFor(() => expect(send).toHaveBeenCalled());
    const event = send.mock.calls[0][0] as NeuralAuditEvent;
    expect(event.tier).toBe("slow");
    await act(async () => {
      const patch = { patch_id: "semantic-fix-duplicate", doc_id: event.doc_id, base_rev: event.rev, block_id: "line-3",
        tier: "L2_MARGIN" as const, edits: [{ from_offset: 0, to_offset: duplicate.length, expected_text: duplicate,
          replacement: "", category: "expression" as const }] };
      results = [{ request_id: event.request_id, suggestions: [{ suggestion_id: "duplicate", doc_id: event.doc_id,
        base_rev: event.rev, block_id: "line-3", line_number: 3, anchor: duplicate, title: "内容重复",
        note: "删除重复段落", category: "consistency", patch }] }];
      notify();
    });
    expect(view.state.doc.toString()).toBe(original);
    const inline = await screen.findByRole("group", { name: "行内改写建议" });
    expect(inline).toHaveTextContent("删除此处");
    fireEvent.click(within(inline).getByRole("button", { name: "应用" }));
    expect(view.state.doc.toString()).toBe(duplicate + "\n\n");
    await act(async () => { expect(undo(view)).toBe(true); });
    expect(view.state.doc.toString()).toBe(original);
  } finally { unmount(); }
});

it("queues a just-finished paragraph while another fast review is still running", async () => {
  localStorage.clear();
  const requests: NeuralAuditEvent[] = [];
  let onResult = () => {};
  let results: NeuralAuditResult[] = [];
  const host = createMockHost();
  const { container, unmount } = render(<NotebookView host={{ ...host, canCreateLocalSessions: true, sessions: {
    withPresentation: () => ({
      listSessionSummaries: async () => [], createSession: async () => ({ actor_id: "model" }),
      openSession: async () => ({ close: async () => {}, send: async (value: NeuralAuditEvent) => {
        if (value.type === "editor.audit") requests.push(value);
      }, store: { getSnapshot: () => ({ auditResults: results }),
        subscribe: (callback: () => void) => { onResult = callback; return () => {}; },
      } }),
    }),
  } as unknown as HostContext["sessions"] }} />);
  try {
    await waitFor(() => expect(screen.getByRole("button", { name: "页边建议" })).toBeTruthy());
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    await typeAndEnter(view, "A first complete paragraph");
    await waitFor(() => expect(requests).toHaveLength(1));
    await act(async () => {
      const tail = view.state.doc.length;
      const next = "\nA second complete paragraph";
      view.dispatch({ changes: { from: tail, insert: next }, selection: { anchor: tail + next.length } });
      const end = view.state.doc.length;
      view.dispatch({ changes: { from: end, insert: "\n\n" }, selection: { anchor: end + 2 } });
      await new Promise(resolve => setTimeout(resolve, 450));
    });
    expect(requests).toHaveLength(1);
    await act(async () => {
      results = [{ request_id: requests[0].request_id, suggestions: [] }];
      onResult();
    });
    await waitFor(() => expect(requests).toHaveLength(2), { timeout: 3000 });
    const second = requests[1];
    expect(second.snapshot.split("\n")[second.line - 1]).toBe("A second complete paragraph");
  } finally { unmount(); }
});

it("switches models from plugin settings and grants only the selected profiles", async () => {
  localStorage.clear();
  const createSession = vi.fn(async () => ({ actor_id: "chosen" }));
  const send = vi.fn(async (_event: unknown) => {});
  const saveModel = vi.fn();
  const host = createMockHost();
  const configured: HostContext = { ...host, canCreateLocalSessions: true,
    config: { models: async () => ({
      profiles: [
        { id: "writing", modelId: "Writer", providerId: "example", accountId: "active" },
        { id: "review", modelId: "Reviewer", providerId: "example", accountId: "active" },
        { id: "logged-out", modelId: "Unavailable", providerId: "example", accountId: "inactive" },
        { id: "text-only", modelId: "Text only", providerId: "example", accountId: "active" },
      ],
      accounts: [{ accountId: "active", providerId: "example", label: "Account" }],
      catalog: [{ providerId: "example", modelId: "Writer" }, { providerId: "example", modelId: "Reviewer" },
        { providerId: "example", modelId: "Text only", supportsTools: false }],
    }), saveModel },
    sessions: { withPresentation: () => ({
      listSessionSummaries: async () => [{ actorId: "legacy", protocol: "duya.notebook/v1", title: "Notebook writing assistance", status: "IDLE" }],
      createSession, openSession: async () => ({ send, close: async () => {}, store: { subscribe: () => () => {} } }),
    }) } as unknown as HostContext["sessions"],
  };
  const { container } = render(<NotebookView host={configured} />);
  render(<NotebookSettings host={configured} />);
  const field = await screen.findByRole("combobox", { name: "写作辅助模型" });
  expect(screen.queryByRole("option", { name: /Unavailable|Text only/ })).toBeNull();
  fireEvent.change(field, { target: { value: "writing" } });
  expect(createSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    grants: [expect.objectContaining({ resource_pattern: "/models/writing", actions: ["complete"] })],
  })));
  const editor = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  await typeAndEnter(editor, "This is a finished paragraph.");
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
    type: "editor.audit", tier: "fast", model_profile: "writing",
  })));
  fireEvent.click(screen.getByRole("switch", { name: "为全文审阅单独选择模型" }));
  fireEvent.change(screen.getByRole("combobox", { name: "全文审阅模型" }), { target: { value: "review" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({
    grants: [
      expect.objectContaining({ resource_pattern: "/models/writing" }),
      expect.objectContaining({ resource_pattern: "/models/review" }),
    ],
  })));
  expect(saveModel).not.toHaveBeenCalled();
});

it("supports in-note find & replace, Ctrl+E reading toggle, live theme reconfiguration, and word count footer", async () => {
  localStorage.clear();
  const host = createMockHost();
  const { container, rerender, unmount } = render(<NotebookView host={host} />);
  const view = () => EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  act(() => {
    view().dispatch({
      changes: { from: 0, to: view().state.doc.length, insert: "---\ntitle: Test\n---\n\n***\n\n```ts\nconst n = 1;\n```\n\n- [ ] todo item\n\nalpha beta alpha" },
      selection: { anchor: 0 },
    });
  });

  // Live preview renders HR and interactive task checkbox
  expect(container.querySelector(".cm-live-hr")).toBeTruthy();
  expect(screen.getByText(/词/)).toBeTruthy();
  const checkbox = await screen.findByRole("checkbox", { name: "切换待办状态" });
  fireEvent.mouseDown(checkbox);
  expect(view().state.doc.toString()).toContain("- [x] todo item");

  // Ctrl+F / Ctrl+H find and replace
  fireEvent.keyDown(view().contentDOM, { key: "h", ctrlKey: true });
  const findInput = await screen.findByRole("textbox", { name: "查找内容" });
  fireEvent.change(findInput, { target: { value: "alpha" } });
  expect(screen.getByText("1 / 2")).toBeTruthy();
  const replaceInput = screen.getByRole("textbox", { name: "替换为" });
  fireEvent.change(replaceInput, { target: { value: "omega" } });
  fireEvent.click(screen.getByRole("button", { name: "全部替换" }));
  expect(view().state.doc.toString()).toContain("omega beta omega");
  fireEvent.keyDown(findInput, { key: "Escape" });
  expect(screen.queryByRole("search", { name: "在笔记中查找与替换" })).toBeNull();

  // Ctrl+E toggles reading view and theme switch preserves undo history
  fireEvent.keyDown(view().contentDOM, { key: "e", ctrlKey: true });
  expect(screen.getByRole("button", { name: "编辑" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(container.firstElementChild!, { key: "e", ctrlKey: true });
  expect(screen.getByRole("button", { name: "阅读预览" }).getAttribute("aria-pressed")).toBe("false");

  rerender(<NotebookView host={{ ...host, theme: "dark" }} />);
  await act(async () => { expect(undo(view())).toBe(true); });
  expect(view().state.doc.toString()).toContain("alpha beta alpha");
  unmount();
});

it("lists inline rewrites in the margin notes rail with jump-to-line and dismiss-all", async () => {
  localStorage.clear();
  const requests: NeuralAuditEvent[] = [];
  let notify = () => {};
  let results: NeuralAuditResult[] = [];
  const host = createMockHost();
  const { container, unmount } = render(<NotebookView host={{ ...host, canCreateLocalSessions: true, sessions: {
    withPresentation: () => ({
      listSessionSummaries: async () => [], createSession: async () => ({ actor_id: "notebook" }),
      openSession: async () => ({ close: async () => {}, send: async (value: NeuralAuditEvent) => {
        if (value.type === "editor.audit") requests.push(value);
      }, store: { getSnapshot: () => ({ auditResults: results }),
        subscribe: (callback: () => void) => { notify = callback; return () => {}; },
      } }),
    }),
  } as unknown as HostContext["sessions"] }} />);
  try {
    await waitFor(() => expect(screen.getByRole("button", { name: "页边建议" })).toBeTruthy());
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const line1 = "第一段句子需要改进。";
    const line3 = "//ai 补充例子";
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: `${line1}\n\n${line3}` }, selection: { anchor: line1.length + 2 } });
    });
    fireEvent.click(screen.getByRole("button", { name: "页边建议" }));
    fireEvent.click(screen.getByRole("button", { name: "检查全文" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    const event = requests[0];
    await act(async () => {
      results = [{
        request_id: event.request_id,
        suggestions: [
          {
            suggestion_id: "s1", doc_id: event.doc_id, base_rev: event.rev, block_id: "line-1",
            line_number: 1, anchor: line1, title: line1, note: "这段可以更简练。", category: "expression",
            patch: { patch_id: "p1", doc_id: event.doc_id, base_rev: event.rev, block_id: "line-1",
              tier: "L2_MARGIN", edits: [{ from_offset: 0, to_offset: line1.length, expected_text: line1, replacement: "第一段更精炼。", category: "expression" }] },
          },
          {
            suggestion_id: "s2", doc_id: event.doc_id, base_rev: event.rev, block_id: "line-3",
            line_number: 3, anchor: line3, title: "补充例子", note: "可以加一个具体例子。", category: "inline_draft",
            draft: "例如在降水预报场景中验证误差分布。",
          },
        ],
      }];
      notify();
    });
    const margin = await screen.findByRole("complementary", { name: "页边建议" });
    expect(within(margin).getByText("行内改写")).toBeTruthy();
    expect(within(margin).getByText("补充例子")).toBeTruthy();
    expect(within(margin).getByRole("button", { name: "定位到第 1 行" })).toBeTruthy();
    fireEvent.click(within(margin).getByRole("button", { name: "全部忽略" }));
    expect(within(margin).queryByText("行内改写")).toBeNull();
    expect(within(margin).queryByText("补充例子")).toBeNull();
  } finally {
    unmount();
  }
});

it("triggers inline_draft immediately on Enter for //ai directives and replaces via inline draft preview", async () => {
  localStorage.clear();
  const requests: NeuralAuditEvent[] = [];
  let notify = () => {};
  let results: NeuralAuditResult[] = [];
  const host = createMockHost();
  const { container, unmount } = render(<NotebookView host={{ ...host, canCreateLocalSessions: true, sessions: {
    withPresentation: () => ({
      listSessionSummaries: async () => [], createSession: async () => ({ actor_id: "notebook" }),
      openSession: async () => ({ close: async () => {}, send: async (value: NeuralAuditEvent) => {
        if (value.type === "editor.audit") requests.push(value);
      }, store: { getSnapshot: () => ({ auditResults: results }),
        subscribe: (callback: () => void) => { notify = callback; return () => {}; },
      } }),
    }),
  } as unknown as HostContext["sessions"] }} />);
  try {
    await waitFor(() => expect(screen.getByRole("button", { name: "页边建议" })).toBeTruthy());
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const directive = "//ai 总结核心结论";
    await typeAndEnter(view, directive);
    await waitFor(() => expect(requests).toHaveLength(1), { timeout: 2000 });
    expect(requests[0].tier).toBe("slow");
    const event = requests[0];
    await act(async () => {
      results = [{
        request_id: event.request_id,
        suggestions: [{
          suggestion_id: "draft-1", doc_id: event.doc_id, base_rev: event.rev, block_id: "line-1",
          line_number: 1, anchor: directive, title: "生成结论", note: "按指令起草", category: "inline_draft",
          draft: "综上，增量缓存与局部校验降低了整体延迟。",
        }],
      }];
      notify();
    });
    const card = await screen.findByRole("group", { name: "AI 草稿预览" });
    expect(card).toHaveTextContent("综上，增量缓存与局部校验降低了整体延迟。");
    fireEvent.click(within(card).getByRole("button", { name: "替换指令" }));
    expect(view.state.doc.toString()).toBe("综上，增量缓存与局部校验降低了整体延迟。\n");
  } finally {
    unmount();
  }
});

it("runs selection tighten from format bar, accepts via Alt+Enter, protects terms, and supports margin polish/retry", async () => {
  localStorage.clear();
  const requests: NeuralAuditEvent[] = [];
  let notify = () => {};
  let results: NeuralAuditResult[] = [];
  const host = createMockHost();
  const { container, unmount } = render(<NotebookView host={{ ...host, canCreateLocalSessions: true, sessions: {
    withPresentation: () => ({
      listSessionSummaries: async () => [], createSession: async () => ({ actor_id: "notebook" }),
      openSession: async () => ({ close: async () => {}, send: async (value: NeuralAuditEvent) => {
        if (value.type === "editor.audit") requests.push(value);
      }, store: { getSnapshot: () => ({ auditResults: results }),
        subscribe: (callback: () => void) => { notify = callback; return () => {}; },
      } }),
    }),
  } as unknown as HostContext["sessions"] }} />);
  try {
    await waitFor(() => expect(screen.getByRole("button", { name: "页边建议" })).toBeTruthy());
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    const text = "这个设计可以进一步精简多余步骤。";
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 4, head: 15 } });
    });
    const tightenBtn = await screen.findByRole("button", { name: "精简" });
    fireEvent.click(tightenBtn);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({ tier: "fast", mode: "tighten", selection: { from: 4, to: 15 } });
    const req1 = requests[0];
    await act(async () => {
      results = [{
        request_id: req1.request_id,
        suggestions: [{
          suggestion_id: "sel-1", doc_id: req1.doc_id, base_rev: req1.rev, block_id: "line-1",
          line_number: 1, anchor: text, title: "可以进一步精简多余步骤", note: "去掉重复修饰", category: "expression",
          patch: { patch_id: "p-sel-1", doc_id: req1.doc_id, base_rev: req1.rev, block_id: "line-1", tier: "L2_MARGIN",
            edits: [{ from_offset: 4, to_offset: 15, expected_text: "可以进一步精简多余步骤", replacement: "能省去多余步骤", category: "expression" }] },
        }],
      }];
      notify();
    });
    const inline = await screen.findByRole("group", { name: "行内改写建议" });
    expect(inline).toHaveTextContent("去掉重复修饰");
    fireEvent.keyDown(view.contentDOM, { key: "Enter", altKey: true });
    expect(view.state.doc.toString()).toBe("这个设计能省去多余步骤。");

    // Protect term from inline card and test margin polish + retry recovery
    fireEvent.click(screen.getByRole("button", { name: "页边建议" }));
    fireEvent.click(screen.getByRole("button", { name: "润色当前段" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]).toMatchObject({ tier: "fast", mode: "polish" });
    const req2 = requests[1];
    await act(async () => {
      results = [{
        request_id: req2.request_id,
        suggestions: [{
          suggestion_id: "p-protect", doc_id: req2.doc_id, base_rev: req2.rev, block_id: "line-1",
          line_number: 1, anchor: view.state.doc.toString(), title: "多余步骤", note: "更换词组", category: "expression",
          patch: { patch_id: "p-prot", doc_id: req2.doc_id, base_rev: req2.rev, block_id: "line-1", tier: "L2_MARGIN",
            edits: [{ from_offset: 7, to_offset: 11, expected_text: "多余步骤", replacement: "繁琐环节", category: "expression" }] },
        }],
      }];
      notify();
    });
    const protectCard = await screen.findByRole("group", { name: "行内改写建议" });
    fireEvent.click(within(protectCard).getByRole("button", { name: "保护此词" }));
    expect(screen.queryByRole("group", { name: "行内改写建议" })).toBeNull();
    expect(JSON.parse(localStorage.getItem("duya.notebook.memory.v1") ?? "{}").protected_terms).toContain("多余步骤");

    // Simulate unavailable model and recover via Retry
    fireEvent.click(screen.getByRole("button", { name: "润色当前段" }));
    await waitFor(() => expect(requests).toHaveLength(3));
    const req3 = requests[2];
    await act(async () => {
      results = [{ request_id: req3.request_id, suggestions: [], unavailable: true }];
      notify();
    });
    const retryBtn = await screen.findByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.getByText("就绪")).toBeTruthy();
  } finally {
    unmount();
  }
});
