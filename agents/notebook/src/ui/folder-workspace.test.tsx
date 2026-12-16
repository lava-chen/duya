/** @vitest-environment jsdom */
import React from "react";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostContext } from "@duya/ui";
import { NotebookView } from "./index.js";
import { markdownOutline } from "./document-outline.js";

// jsdom does not provide the layout APIs CodeMirror uses on its first frame.
beforeEach(() => {
  localStorage.clear();
  for (const [name, open] of [["showModal", true], ["close", false]] as const) {
    if (!HTMLDialogElement.prototype[name]) Object.defineProperty(HTMLDialogElement.prototype, name, {
      configurable: true, value(this: HTMLDialogElement) { this.open = open; },
    });
  }
  if (!Range.prototype.getClientRects) {
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  }
});
afterEach(cleanup);

it("opens the folder without creating a note; expands the tree and opens files in tabs", async () => {
  const read = vi.fn(async (_actor: string, file: string) => file.startsWith("docs")
    ? "# Main title\n\n## Chapter\n\n| A | B |\n|---|---|\n| one | two |\n"
    : "# README\n");
  const list = vi.fn(async (_actor: string, directory: string) => ({ next_cursor: null, entries: directory
    ? [{ name: "Chapter.md", kind: "file" }] : [{ name: "docs", kind: "dir" }, { name: "README.md", kind: "file" }, { name: "code.py", kind: "file" }] }));
  const create = vi.fn(async () => ({ actor_id: "vault" }));
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession: create, listSessionSummaries: async () => [], listWorkspaceFiles: list, readWorkspaceFile: read,
    }) }, bridge: { chooseDirectory: async () => "/repo/vault" },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  const { container } = render(<NotebookView host={host} />);
  expect(container.querySelector(".cm-editor")).toBeNull();
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
  const tree = await screen.findByRole("list", { name: "文件树" });
  expect(screen.getByRole("tab", { name: "新标签页" }).getAttribute("aria-selected")).toBe("true");
  expect(read).not.toHaveBeenCalled();
  expect(within(tree).queryByText("code.py")).toBeNull();
  fireEvent.click(within(tree).getByRole("button", { name: "docs" }));
  fireEvent.click(await within(tree).findByRole("button", { name: "Chapter" }));
  expect((await screen.findByRole("tab", { name: "Chapter" })).getAttribute("aria-selected")).toBe("true");
  expect(container.querySelector(".cm-live-h1")).toBeTruthy();
  const table = await screen.findByRole("table");
  expect(table.closest(".cm-editor")).toBeTruthy();
  const editor = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  fireEvent.mouseDown(table);
  expect(editor.state.doc.lineAt(editor.state.selection.main.head).text).toBe("| A | B |");
  expect(screen.queryByRole("table")).toBeNull();
  act(() => editor.dispatch({ selection: { anchor: 0 } }));
  expect(await screen.findByRole("table")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "阅读预览" }));
  expect(screen.getByRole("heading", { level: 2, name: "Chapter" })).toBeTruthy();
  expect(screen.getByRole("table")).toBeTruthy();
  expect(screen.getByRole("navigation", { name: "文档目录" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
  expect(screen.getByRole("tab", { name: "新标签页" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("tab", { name: "Chapter" }));
  expect(screen.getByRole("button", { name: "编辑" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("heading", { level: 2, name: "Chapter" })).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
});

it("ignores headings inside fences and includes Setext headings", () => {
  expect(markdownOutline("# Start\n\n~~~sh\n# Fake\n~~~\n\nAppendix\n--------\n")).toEqual([
    { level: 1, text: "Start", line: 1 }, { level: 2, text: "Appendix", line: 7 },
  ]);
});

it("renders only completed fences and keeps other inline links rendered while editing one", async () => {
  const source = "# Start\n\n[First](first.md) and [Second](second.md)\n\n~~~ts\nconst value = 1;\n~~~\n\n~~~mermaid\nflowchart LR\n";
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession: async () => ({ actor_id: "vault" }), listSessionSummaries: async () => [],
      listWorkspaceFiles: async () => ({ next_cursor: null, entries: [{ name: "Note.md", kind: "file" }] }),
      readWorkspaceFile: async () => source,
    }) }, bridge: { chooseDirectory: async () => "/repo/vault" },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  const { container } = render(<NotebookView host={host} />);
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
  fireEvent.click(await screen.findByRole("button", { name: "Note" }));
  await screen.findByRole("button", { name: "复制代码" });
  expect(container.querySelectorAll("[data-notebook-live-block]")).toHaveLength(1);
  expect(Array.from(container.querySelectorAll(".cm-live-link"), el => el.textContent)).toEqual(["First", "Second"]);
  const editor = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  act(() => editor.dispatch({ selection: { anchor: source.indexOf("first.md") } }));
  expect(Array.from(container.querySelectorAll(".cm-live-link"), el => el.textContent)).toEqual(["Second"]);
  expect(container.querySelector(".cm-content")?.textContent).toContain("[First](first.md)");
  expect(editor.state.doc.toString()).toBe(source);
});

it("keeps the cursor and undo history when switching between open Markdown tabs", async () => {
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession: async () => ({ actor_id: "vault" }), listSessionSummaries: async () => [],
      listWorkspaceFiles: async () => ({ next_cursor: null, entries: [
        { name: "First.md", kind: "file" }, { name: "Second.md", kind: "file" },
      ] }),
      readWorkspaceFile: async (_actor: string, path: string) => path === "First.md" ? "第一段\n\n继续写" : "另一篇",
    }) }, bridge: { chooseDirectory: async () => "/repo/vault" },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  const { container } = render(<NotebookView host={host} />);
  const view = () => EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
  fireEvent.click(await screen.findByRole("button", { name: "First" }));
  await screen.findByRole("tab", { name: "First" });
  act(() => { const end = view().state.doc.length; view().dispatch({ changes: { from: end, insert: "下去" }, selection: { anchor: end + 2 } }); });
  fireEvent.click(screen.getByRole("button", { name: "Second" }));
  await screen.findByRole("tab", { name: "Second" });
  fireEvent.click(screen.getByRole("tab", { name: "First" }));
  expect(view().state.selection.main.head).toBe(view().state.doc.length);
  expect(view().state.doc.toString()).toBe("第一段\n\n继续写下去");
  fireEvent.keyDown(view().contentDOM, { key: "z", ctrlKey: true });
  expect(view().state.doc.toString()).toBe("第一段\n\n继续写");
});

it("puts keyboard focus on a file rather than on a noninteractive tree wrapper", async () => {
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession: async () => ({ actor_id: "vault" }), listSessionSummaries: async () => [],
      listWorkspaceFiles: async () => ({ next_cursor: null, entries: [{ name: "Note.md", kind: "file" }] }),
      readWorkspaceFile: async () => "继续写",
    }) }, bridge: { chooseDirectory: async () => "/repo/vault" },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  render(<NotebookView host={host} />);
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
  const file = await screen.findByRole("button", { name: "Note" });
  fireEvent.click(screen.getByRole("button", { name: /从文件树打开/ }));
  expect(document.activeElement).toBe(file);
});

it("keeps a draft typed while another vault is loading", async () => {
  let resolveOther!: (value: { entries: []; next_cursor: null }) => void;
  let selections = 0;
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession: async ({ environment }: { environment?: string }) => ({ actor_id: environment }),
      listSessionSummaries: async () => [],
      listWorkspaceFiles: async (actor: string) => actor === "/second"
        ? new Promise(resolve => { resolveOther = resolve; })
        : ({ next_cursor: null, entries: [{ name: "Note.md", kind: "file" }] }),
      readWorkspaceFile: async () => "继续写",
    }) }, bridge: { chooseDirectory: async () => ++selections === 1 ? "/first" : "/second" },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  host.sessions.workspaceBinding = (path => path) as typeof host.sessions.workspaceBinding;
  const { container } = render(<NotebookView host={host} />);
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
  fireEvent.click(await screen.findByRole("button", { name: "Note" }));
  await screen.findByRole("tab", { name: "Note" });
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "打开新文件夹…" }));
  await waitFor(() => expect(resolveOther).toBeTypeOf("function"));
  const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "下去" } }));
  await act(async () => resolveOther({ next_cursor: null, entries: [] }));
  expect((await screen.findByRole("alert")).textContent).toContain("切换笔记库前");
  expect(view.state.doc.toString()).toBe("继续写下去");
});

describe("saving through the guarded file port", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps newer typing dirty when an older save is acknowledged", async () => {
    const { webcrypto, createHash } = await import("node:crypto");
    vi.stubGlobal("crypto", webcrypto);
    const original = "# Rain\r\n\r\n写作\r\n";
    const written: Array<{ guard: { id: string; etag: string }; content: string }> = [];
    let confirmed: Array<{ id: string; ok: boolean }> = [];
    let signalSaved = () => {};
    const host = {
      sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
        createSession: async () => ({ actor_id: "vault" }), listSessionSummaries: async () => [],
        listWorkspaceFiles: async () => ({ next_cursor: null, entries: [{ name: "Note.md", kind: "file" }] }),
        readWorkspaceFile: async () => original,
        openSession: async () => ({ send: async (msg: typeof written[number]) => { written.push(msg); }, close: async () => {},
          store: { subscribe: (listener: () => void) => { signalSaved = listener; return () => {}; },
            getSnapshot: () => ({ vaultSaves: confirmed }) },
        }),
      }) }, bridge: { chooseDirectory: async () => "/root" },
      locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
    } as unknown as HostContext;
    const { container } = render(<NotebookView host={host} />);
    fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
    fireEvent.click(await screen.findByRole("button", { name: "Note" }));
    await screen.findByRole("tab", { name: "Note" });
    expect(screen.queryByRole("button", { name: "保存", exact: true })).toBeNull();
    expect(screen.queryByRole("button", { name: "自动保存" })).toBeNull();
    await screen.findByRole("textbox", { name: "笔记正文" });
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "旧稿\n" } }));
    await waitFor(() => expect(written).toHaveLength(1), { timeout: 3000 });
    expect(written[0].content).toBe(original + "旧稿\r\n");
    expect(written[0].guard.etag).toBe("sha256:" + createHash("sha256").update(original).digest("hex"));
    expect(screen.getByRole("status").textContent).toContain("保存中");
    act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "续写" } }));
    confirmed = [{ id: written[0].guard.id, ok: true }];
    await act(async () => signalSaved());
    expect(view.state.doc.toString()).toMatch(/旧稿\n续写$/);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("待自动保存"));
    await waitFor(() => expect(written).toHaveLength(2), { timeout: 3000 });
    expect(written[1].guard.etag).toBe("sha256:" + createHash("sha256").update(written[0].content).digest("hex"));
    confirmed = [{ id: written[1].guard.id, ok: false }];
    await act(async () => signalSaved());
    expect(await screen.findByRole("button", { name: "复制草稿" })).toBeTruthy();
    expect(view.state.doc.toString()).toMatch(/旧稿\n续写$/);
  });
});

it("reopens an authorized recent vault and previews the last file without creating a new session", async () => {
  localStorage.clear();
  const chooseDirectory = vi.fn(async () => "/repo/vault");
  const createSession = vi.fn(async () => ({ actor_id: "vault" }));
  const listSessionSummaries = vi.fn(async () => [] as Array<Record<string, string>>);
  const readWorkspaceFile = vi.fn(async () => "之前写好的文章");
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession, listSessionSummaries, readWorkspaceFile,
      listWorkspaceFiles: async (_: string, path: string) => ({ next_cursor: null, entries: path
        ? [{ name: "Note.md", kind: "file" }] : [{ name: "docs", kind: "dir" }] }),
    }) }, bridge: { chooseDirectory },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  const first = render(<NotebookView host={host} />);
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
  fireEvent.click(await screen.findByRole("button", { name: "docs" }));
  fireEvent.click(await screen.findByRole("button", { name: "Note" }));
  await screen.findByRole("tab", { name: "Note" });
  expect(localStorage.getItem("duya.notebook.recent-folder.v1")).not.toContain("之前写好的文章");
  first.unmount();
  // A path alone must never mint access to a folder.
  const second = render(<NotebookView host={host} />);
  expect((await screen.findByRole("alert")).textContent).toContain("请重新选择文件夹");
  expect(createSession).toHaveBeenCalledTimes(1);
  expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
  second.unmount();
  listSessionSummaries.mockResolvedValue([{ actorId: "vault", protocol: "duya.notebook/v1",
    title: "Notebook folder vault (files v1)", workspace: "/repo/vault", status: "IDLE" }]);
  localStorage.setItem("duya.notebook.restore-last-note.v1", "false");
  const blank = render(<NotebookView host={host} />);
  await screen.findByRole("button", { name: "docs" });
  expect(screen.queryByRole("tab", { name: "Note" })).toBeNull();
  expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
  blank.unmount();
  localStorage.removeItem("duya.notebook.restore-last-note.v1");
  render(<NotebookView host={host} />);
  expect((await screen.findByRole("tab", { name: "Note" })).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("button", { name: "docs" }).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("button", { name: "Note" }).getAttribute("aria-current")).toBe("true");
  expect(createSession).toHaveBeenCalledTimes(1);
  expect(chooseDirectory).toHaveBeenCalledTimes(1);
});

it("switches between recent authorized vaults without prompting, and uses the picker only for new folders", async () => {
  localStorage.clear();
  localStorage.setItem("duya.notebook.folder-history.v1", JSON.stringify([
    { folder: "/repo/first" }, { folder: "/repo/second" },
  ]));
  const chooseDirectory = vi.fn(async () => "/repo/new");
  const createSession = vi.fn(async () => ({ actor_id: "new" }));
  const listSessionSummaries = async () => ["first", "second"].map(name => ({
    actorId: name, protocol: "duya.notebook/v1", title: "Notebook folder vault (files v1)", workspace: `/repo/${name}`, status: "IDLE",
  }));
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession, listSessionSummaries,
      listWorkspaceFiles: async (actorId: string) => ({ next_cursor: null, entries: [{ name: `${actorId}.md`, kind: "file" }] }),
    }) }, bridge: { chooseDirectory },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  render(<NotebookView host={host} />);
  await screen.findByRole("button", { name: "first" });
  expect(screen.queryByText("保护词表")).toBeNull();
  expect(chooseDirectory).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
  const recent = screen.getByRole("dialog", { name: "最近打开的笔记库" });
  fireEvent.click(within(recent).getByRole("button", { name: /second/ }));
  await screen.findByRole("button", { name: "second" });
  expect(chooseDirectory).not.toHaveBeenCalled();
  expect(createSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
  fireEvent.click(screen.getByRole("button", { name: "打开新文件夹…" }));
  await screen.findByRole("button", { name: "new" });
  expect(chooseDirectory).toHaveBeenCalledTimes(1);
  expect(createSession).toHaveBeenCalledTimes(1);
});

it("creates and opens a unique blank Markdown note under the latest selected folder", async () => {
  const disk = new Map([["docs/未命名.md", "既有文章"]]);
  const writes: Array<{ doc_id: string; content: string; guard: { etag: string | null } }> = [];
  let listener = () => {};
  let saves: Array<{ id: string; ok: boolean }> = [];
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession: async () => ({ actor_id: "vault" }), listSessionSummaries: async () => [],
      listWorkspaceFiles: async (_: string, parent: string) => ({
        next_cursor: null,
        entries: parent === "docs" ? [...disk.keys()].filter(key => key.startsWith("docs/")).map(key => ({ name: key.slice(5), kind: "file" }))
          : [{ name: "docs", kind: "dir" }, { name: "Root.md", kind: "file" }],
      }),
      openSession: async () => ({
        close: async () => {},
        store: { getSnapshot: () => ({ vaultSaves: saves }), subscribe: (callback: () => void) => { listener = callback; return () => {}; } },
        send: async (event: typeof writes[number] & { guard: { id: string } }) => {
          writes.push(event);
          const ok = event.guard.etag === null && !disk.has(event.doc_id);
          if (ok) disk.set(event.doc_id, event.content);
          saves = [{ id: event.guard.id, ok }];
          listener();
        },
      }),
    }) }, bridge: { chooseDirectory: async () => "/repo/vault" },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  const { container } = render(<NotebookView host={host} />);
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
  fireEvent.click(await screen.findByRole("button", { name: "docs" }));
  fireEvent.click(screen.getByRole("button", { name: "新建笔记", exact: true }));
  expect((await screen.findByRole("tab", { name: "未命名 1" })).getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByRole("textbox", { name: "笔记名称" })).toBeNull();
  const editor = container.querySelector(".cm-content");
  await waitFor(() => expect(document.activeElement).toBe(editor));
  fireEvent.keyDown(editor!, { key: "n", ctrlKey: true });
  expect((await screen.findByRole("tab", { name: "未命名 2" })).getAttribute("aria-selected")).toBe("true");
  expect(writes.map(({ doc_id, guard }) => [doc_id, guard.etag])).toEqual([["docs/未命名 1.md", null], ["docs/未命名 2.md", null]]);
  expect(disk.get("docs/未命名.md")).toBe("既有文章");
  expect(disk.get("docs/未命名 2.md")).toBe("");
});

it("creates the outline from real Markdown and ignores front matter and display-math internals", () => {
  const note = ["---", "title: Rain", "# fake YAML heading", "---", "", "# 真正的标题 **重点**", "",
    "$$", "# fake math heading", "$$", "", "第二段", "跨行标题", "==========", "", "> ## 引用标题"].join("\n");
  expect(markdownOutline(note)).toEqual([
    { level: 1, line: 6, text: "真正的标题 重点" },
    { level: 1, line: 12, text: "第二段 跨行标题" },
    { level: 2, line: 16, text: "引用标题" },
  ]);
});

it("refreshes vault folders, resets working folder to root, and quick-opens notes with Ctrl+P", async () => {
  let rootEntries: Array<{ name: string; kind: "dir" | "file" }> = [
    { name: "docs", kind: "dir" },
    { name: "Root.md", kind: "file" },
  ];
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession: async () => ({ actor_id: "vault" }),
      listSessionSummaries: async () => [],
      listWorkspaceFiles: async (_: string, parent: string) => ({
        next_cursor: null,
        entries: parent === "docs" ? [{ name: "Guide.md", kind: "file" }] : rootEntries,
      }),
      readWorkspaceFile: async (_: string, path: string) => `# ${path}`,
    }) },
    bridge: { chooseDirectory: async () => "/repo/vault" },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  render(<NotebookView host={host} />);
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
  fireEvent.click(await screen.findByRole("button", { name: "docs" }));
  expect(screen.getByRole("button", { name: "切回根目录" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "切回根目录" }));
  expect(screen.queryByRole("button", { name: "切回根目录" })).toBeNull();

  rootEntries = [...rootEntries, { name: "Added.md", kind: "file" }];
  fireEvent.click(screen.getByRole("button", { name: "刷新目录" }));
  expect(await screen.findByRole("button", { name: "Added" })).toBeTruthy();

  fireEvent.keyDown(screen.getByLabelText("笔记库"), { key: "p", ctrlKey: true });
  const quickDialog = await screen.findByRole("dialog", { name: "快速打开笔记" });
  const filter = within(quickDialog).getByRole("textbox", { name: "搜索笔记" });
  await waitFor(() => expect(within(quickDialog).getByRole("option", { name: /Guide/ })).toBeTruthy());
  fireEvent.change(filter, { target: { value: "Guide" } });
  fireEvent.keyDown(filter, { key: "Enter" });
  expect((await screen.findByRole("tab", { name: "Guide" })).getAttribute("aria-selected")).toBe("true");
});

it("preserves editor undo history when renaming the active note and supports conflict recovery", async () => {
  const { webcrypto } = await import("node:crypto");
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } });
  let disk = "# Disk\n";
  let nextSaveOk = false;
  let signalFile = () => {};
  let fileResults: Array<{ id: string; ok: boolean; reason?: string }> = [];
  let signalSave = () => {};
  let saveResults: Array<{ id: string; ok: boolean }> = [];
  let files: Array<{ name: string; kind: "dir" | "file" }> = [{ name: "Draft.md", kind: "file" }];
  const host = {
    sessions: { workspaceBinding: vi.fn(), withPresentation: () => ({
      createSession: async () => ({ actor_id: "vault" }),
      listSessionSummaries: async () => [{ actorId: "vault", protocol: "duya.notebook/v1",
        title: "Notebook folder vault (files v2)", workspace: "/repo/vault", status: "IDLE" }],
      listWorkspaceFiles: async () => ({ next_cursor: null, entries: files }),
      readWorkspaceFile: async () => disk,
      openSession: async () => ({
        close: async () => {},
        send: async (event: { type: string; id?: string; guard?: { id: string }; target?: string }) => {
          if (event.type === "vault.file" && event.id) {
            if (event.target) files = [{ name: event.target, kind: "file" }];
            fileResults = [{ id: event.id, ok: true }];
            signalFile();
          } else if (event.type === "doc.save" && event.guard) {
            saveResults = [{ id: event.guard.id, ok: nextSaveOk }];
            signalSave();
          }
        },
        store: {
          getSnapshot: () => ({ vaultFiles: fileResults, vaultSaves: saveResults }),
          subscribe: (listener: () => void) => {
            const prevF = signalFile;
            const prevS = signalSave;
            signalFile = () => { prevF(); listener(); };
            signalSave = () => { prevS(); listener(); };
            return () => {};
          },
        },
      }),
    }) },
    bridge: { chooseDirectory: async () => "/repo/vault" },
    locale: "zh-CN", theme: "dark", canCreateLocalSessions: true, notify() {},
  } as unknown as HostContext;
  try {
    const { container } = render(<NotebookView host={host} />);
    fireEvent.click(screen.getByRole("button", { name: "打开文件夹作为笔记库" }));
    const fileBtn = await screen.findByRole("button", { name: "Draft" });
    fireEvent.click(fileBtn);
    await screen.findByRole("tab", { name: "Draft" });
    const view = () => EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;

    // Type an edit, save is mocked to fail, test copy-draft notice + reload-from-disk.
    act(() => view().dispatch({ changes: { from: view().state.doc.length, insert: "Unsaved" } }));
    fireEvent.keyDown(view().contentDOM, { key: "s", ctrlKey: true });
    const copyBtn = await screen.findByRole("button", { name: "复制草稿" });
    fireEvent.click(copyBtn);
    await waitFor(() => expect(screen.getByText(/草稿已复制/)).toBeTruthy());
    expect(screen.getByRole("alert").textContent).not.toContain("草稿已复制");

    disk = "# External\n";
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() => expect(view().state.doc.toString()).toBe("# External\n"));
    expect(screen.queryByRole("button", { name: "重新加载" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "关闭通知" }));

    // Type, save cleanly, then rename active note: tab updates and undo still reverts the edit.
    nextSaveOk = true;
    act(() => view().dispatch({ changes: { from: view().state.doc.length, insert: "Typed" } }));
    fireEvent.keyDown(view().contentDOM, { key: "s", ctrlKey: true });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("已保存"));
    fireEvent.contextMenu(await screen.findByRole("button", { name: "Draft" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    fireEvent.change(screen.getByRole("textbox", { name: "新名称" }), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "重命名", exact: true }));
    expect((await screen.findByRole("tab", { name: "Renamed" })).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(view().contentDOM, { key: "z", ctrlKey: true });
    expect(view().state.doc.toString()).toBe("# External\n");
  } finally {
    vi.unstubAllGlobals();
  }
});
