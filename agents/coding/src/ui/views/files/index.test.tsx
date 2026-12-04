/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiExtensionProvider, UiShellHost } from "../../workbench/runtime/activation";
import { createBuiltinUiExtensions } from "../index";

afterEach(cleanup);
it("registers files and opens a host file in the workbench", async () => {
  const port = { list: vi.fn(async () => [{ path: "src/a.ts", name: "a.ts", kind: "file" as const }]), read: vi.fn(async () => "export const value = 1;") };
  const activated = activateUi({ includeBuiltins: false, extraExtensions: createBuiltinUiExtensions({ files: port }) });
  expect(activated.registry.resolvePanelPage("builtin.files")).toBeTruthy();
  expect(activated.registry.getCommands().some((command) => command.id === "files")).toBe(true);
  render(<UiShellHost activated={activated} projection={createInitialProjection("a", null)} sessions={[{ actorId: "a", protocol: null, traits: [], status: "ACTIVE", title: null, workspace: "/repo", cpSeq: 0, parentActorId: null, forkedFromActorId: null, createdAtMs: 0, updatedAtMs: 0 }]} />);
  fireEvent.click(screen.getByRole("button", { name: "Files" }));
  fireEvent.click(await screen.findByText("a.ts"));
  expect(await screen.findByLabelText("src/a.ts", { selector: "pre" })).toBeTruthy();
  expect(port.read).toHaveBeenCalledWith("/repo", "src/a.ts", "a");
  expect(screen.getByLabelText("src/a.ts", { selector: "pre" }).textContent).toContain("export const value = 1;");
  expect(await screen.findByText("const", { selector: ".hljs-keyword" })).toBeTruthy();
});
it("shows a disconnected fallback", () => {
  render(<UiShellHost activated={activateUi({})} projection={null} />);
  fireEvent.click(screen.getByRole("button", { name: "Files" }));
  expect(screen.getByText("Files unavailable")).toBeTruthy();
});

it("navigates directories and reloads when the active workspace changes", async () => {
  const port = {
    list: vi.fn(async (root: string, path: string) => path ? [{ path: `${path}/nested.txt`, name: "nested.txt", kind: "file" as const }] : [{ path: "src", name: `${root} src`, kind: "directory" as const }]),
    read: vi.fn(async () => "nested content"),
  };
  const activated = activateUi({ includeBuiltins: false, extraExtensions: createBuiltinUiExtensions({ files: port }) });
  const projection = createInitialProjection("a", null);
  const summary = (workspace: string) => ({ actorId: "a", protocol: null, traits: [], status: "ACTIVE" as const, title: null, workspace, cpSeq: 0, parentActorId: null, forkedFromActorId: null, createdAtMs: 0, updatedAtMs: 0 });
  const view = render(<UiShellHost activated={activated} projection={projection} sessions={[summary("/one")]} />);
  fireEvent.click(screen.getByRole("button", { name: "Files" }));
  fireEvent.click(await screen.findByText("/one src"));
  fireEvent.click(await screen.findByText("nested.txt"));
  expect(await screen.findByText("nested content")).toBeTruthy();
  expect(port.list).toHaveBeenCalledWith("/one", "src", "a");
  view.rerender(<UiShellHost activated={activated} projection={projection} sessions={[summary("/two")]} />);
  expect(await screen.findByText("/two src")).toBeTruthy();
  expect(port.list).toHaveBeenCalledWith("/two", "", "a");
  expect(port.read).toHaveBeenCalledWith("/one", "src/nested.txt", "a");
});


it("changes extension labels when the host locale changes", () => {
  const activated = activateUi({});
  const view = render(<UiExtensionProvider activated={activated} locale="zh-CN"><UiShellHost activated={activated} projection={null} /></UiExtensionProvider>);
  expect(screen.getByRole("button", { name: "文件" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "文件" }));
  expect(screen.getByText("文件功能不可用")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("打开命令面板"));
  fireEvent.click(screen.getByText("面板: 文件"));
  expect(screen.getByLabelText("关闭 文件")).toBeTruthy();
  view.rerender(<UiExtensionProvider activated={activated} locale="en"><UiShellHost activated={activated} projection={null} /></UiExtensionProvider>);
  expect(screen.getByText("Files unavailable")).toBeTruthy();
  expect(screen.getByLabelText("Close Files")).toBeTruthy();
});

it("pins preview tabs, closes them independently, and hides the file tree without closing the viewer", async () => {
  const port = {
    list: vi.fn(async () => ["one.txt", "two.txt", "three.txt"].map(path => ({ path, name: path, kind: "file" as const }))),
    read: vi.fn(async (_root: string, path: string) => "Preview: " + path),
  };
  const activated = activateUi({ includeBuiltins: false, extraExtensions: createBuiltinUiExtensions({ files: port }) });
  const session = { actorId: "a", protocol: null, traits: [], status: "ACTIVE" as const, title: null, workspace: "/repo", cpSeq: 0, parentActorId: null, forkedFromActorId: null, createdAtMs: 0, updatedAtMs: 0 };
  render(<UiShellHost activated={activated} projection={createInitialProjection("a", null)} sessions={[session]} />);
  fireEvent.click(screen.getByRole("button", { name: "Files" }));
  fireEvent.click(await screen.findByText("one.txt"));
  fireEvent.doubleClick(within(screen.getByRole("group", { name: "Open files" })).getByRole("button", { name: "one.txt", exact: true }));
  fireEvent.click(screen.getByText("two.txt"));
  fireEvent.click(screen.getByText("three.txt"));
  expect(screen.getByRole("button", { name: "Close one.txt" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close two.txt" })).toBeNull();
  const filter = screen.getByRole("searchbox", { name: "Filter loaded files" });
  fireEvent.change(filter, { target: { value: "one" } });
  expect(within(screen.getByRole("complementary", { name: "File tree" })).queryByTitle("three.txt")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Hide file tree" }));
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(await screen.findByText("Preview: three.txt")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close three.txt" }));
  expect(await screen.findByText("Preview: one.txt")).toBeTruthy();
});
