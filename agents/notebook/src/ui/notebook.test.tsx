// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import type { HostContext } from "@duya/ui";
import { NotebookView } from "./index.js";
import { applyGardenerPatchToView, shimmerField } from "./cm-live-preview.js";
import type { GardenerPatch } from "../protocol.js";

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
    notify: vi.fn(),
  };
}

describe("NotebookView UI & CodeMirror harness", () => {
  it("renders Obsidian-like vault, single-paper canvas, ambient indicator, and CodeMirror editor", () => {
    const { container, unmount } = render(<NotebookView host={createMockHost()} />);
    expect(screen.getByLabelText("Vault notes")).toBeTruthy();
    expect(screen.getByLabelText("笔记标题")).toBeTruthy();
    expect(screen.getByText("就绪")).toBeTruthy();
    expect(container.querySelector(".cm-editor")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("新建笔记"));
    const titleInput = screen.getByLabelText("笔记标题") as HTMLInputElement;
    expect(titleInput.value).toBe("未命名笔记");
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
