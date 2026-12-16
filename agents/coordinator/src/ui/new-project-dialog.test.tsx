/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HostContext } from "@duya/ui";
import { NewProjectDialog } from "./new-project-dialog.js";

afterEach(cleanup);
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

it("requires a named project and selected workspace, and lets users cancel a valid form", async () => {
  const host = { bridge: { chooseDirectory: async () => "/work/hydro" } } as unknown as HostContext;
  const onCreate = vi.fn();
  const onClose = vi.fn();
  render(<NewProjectDialog host={host} projects={[]} zh onCreate={onCreate} onClose={onClose} onOpenExisting={vi.fn()} />);
  const name = screen.getByLabelText("项目名称");
  const submit = screen.getByRole("button", { name: "创建项目" }) as HTMLButtonElement;
  fireEvent.change(name, { target: { value: "三花间" } });
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "工作区" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "打开文件夹…" }));
  await screen.findByText("/work/hydro");
  expect(submit.disabled).toBe(false);
  fireEvent.change(name, { target: { value: " " } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(name, { target: { value: "三花间" } });
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(onCreate).not.toHaveBeenCalled();
});
