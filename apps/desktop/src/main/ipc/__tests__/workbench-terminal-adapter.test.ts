import { expect, it, vi } from "vitest";
import { createDesktopWorkbenchTerminal } from "../../../renderer/workbench-terminal";

it("routes output by terminal id and unsubscribes when closed", async () => {
  let output: (event: { id: string; data: string }) => void = () => {};
  const offOutput = vi.fn(); const offExit = vi.fn();
  const bridge = {
    terminal: { spawn: vi.fn(async () => ({ ok: true })), write: vi.fn(async () => ({ ok: true })), resize: vi.fn(async () => ({ ok: true })), kill: vi.fn(async () => ({ ok: true })) },
    onTerminalOutput: (callback: typeof output) => { output = callback; return offOutput; },
    onTerminalExit: () => offExit,
  };
  const onData = vi.fn();
  const handle = await createDesktopWorkbenchTerminal(bridge).open({ workspace: "/repo", cols: 80, rows: 24, onData, onExit: vi.fn() });
  const id = bridge.terminal.spawn.mock.calls[0]![0].id;
  output({ id: "other", data: "ignored" }); output({ id, data: "hello" });
  expect(onData).toHaveBeenCalledOnce(); expect(onData).toHaveBeenCalledWith("hello");
  await handle.write("x"); expect(bridge.terminal.write).toHaveBeenCalledWith(id, "x");
  await handle.close(); expect(bridge.terminal.kill).toHaveBeenCalledWith(id); expect(offOutput).toHaveBeenCalledOnce(); expect(offExit).toHaveBeenCalledOnce();
});
