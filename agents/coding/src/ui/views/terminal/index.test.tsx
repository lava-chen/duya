/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiShellHost } from "../../workbench/runtime/activation";
import { createBuiltinUiExtensions } from "../index";

const mock = vi.hoisted(() => ({ write: vi.fn(), dispose: vi.fn(), onData: null as null | ((data: string) => void) }));
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  cols = 80; rows = 24; options = {};
  loadAddon() {} open() {} focus() {} write(data: string) { mock.write(data); }
  onData(callback: (data: string) => void) { mock.onData = callback; return { dispose() {} }; }
  dispose() { mock.dispose(); }
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("opens a terminal, connects output and input, and closes the host handle", async () => {
  const handle = { write: vi.fn(async () => {}), resize: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  let output: (data: string) => void = () => {};
  const port = { open: vi.fn(async (options: { onData(data: string): void }) => { output = options.onData; return handle; }) };
  const activated = activateUi({ includeBuiltins: false, extraExtensions: createBuiltinUiExtensions({ terminal: port }) });
  expect(activated.registry.resolvePanelPage("builtin.terminal")).toBeTruthy();
  expect(activated.registry.getCommands().some((command) => command.id === "terminal")).toBe(true);
  const session = { actorId: "a", protocol: null, traits: [], status: "ACTIVE" as const, title: null, workspace: "/repo", cpSeq: 0, parentActorId: null, forkedFromActorId: null, createdAtMs: 0, updatedAtMs: 0 };
  render(<UiShellHost activated={activated} projection={createInitialProjection("a", null)} sessions={[session]} />);
  fireEvent.click(screen.getByRole("button", { name: "终端" }));
  await waitFor(() => expect(handle.resize).toHaveBeenCalled());
  output("prompt"); expect(mock.write).toHaveBeenCalledWith("prompt");
  mock.onData?.("ls\r"); await waitFor(() => expect(handle.write).toHaveBeenCalledWith("ls\r"));
  fireEvent.click(screen.getByLabelText("Close 终端"));
  await waitFor(() => expect(handle.close).toHaveBeenCalledOnce());
});

it("closes a terminal that finishes opening after its panel is closed", async () => {
  const { act } = await import("@testing-library/react");
  const handle = { write: vi.fn(async () => {}), resize: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  let finish: (value: typeof handle) => void = () => {};
  const open = vi.fn(() => new Promise<typeof handle>((resolve) => { finish = resolve; }));
  const session = { actorId: "a", protocol: null, traits: [], status: "ACTIVE" as const, title: null, workspace: "/repo", cpSeq: 0, parentActorId: null, forkedFromActorId: null, createdAtMs: 0, updatedAtMs: 0 };
  render(<UiShellHost activated={activateUi({ includeBuiltins: false, extraExtensions: createBuiltinUiExtensions({ terminal: { open } }) })} projection={createInitialProjection("a", null)} sessions={[session]} />);
  fireEvent.click(screen.getByRole("button", { name: "终端" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByLabelText("Close 终端"));
  await act(async () => { finish(handle); });
  expect(handle.close).toHaveBeenCalledOnce();
});
