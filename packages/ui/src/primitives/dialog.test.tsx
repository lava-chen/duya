/** @vitest-environment jsdom */
import React, { StrictMode, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Button, Dialog, Input } from "@duya/ui/primitives";

const prototype = HTMLDialogElement.prototype;
const originalShow = Object.getOwnPropertyDescriptor(prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(prototype, "close");
const closeWhileConnected = vi.fn();

beforeEach(() => {
  // jsdom lacks native top-layer dialogs. Record teardown order rather than simulating focus return.
  Object.defineProperties(prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) {
      closeWhileConnected(this.isConnected);
      this.open = false;
    } },
  });
});

afterEach(() => {
  cleanup();
  for (const [key, descriptor] of [["showModal", originalShow], ["close", originalClose]] as const) {
    if (descriptor) Object.defineProperty(prototype, key, descriptor);
    else Reflect.deleteProperty(prototype, key);
  }
  closeWhileConnected.mockClear();
});

function cancel(name: string) {
  const event = new Event("cancel", { cancelable: true, bubbles: false });
  fireEvent(screen.getByRole("dialog", { name }), event);
  expect(event.defaultPrevented).toBe(true);
}

it("focuses the requested field and closes while attached so the browser can restore focus", () => {
  const { unmount } = render(<StrictMode>
    <Dialog title="Rename" closeLabel="Close" onClose={() => {}}>
      <Input data-duya-dialog-focus aria-label="Name" />
    </Dialog>
  </StrictMode>);
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name" }));
  closeWhileConnected.mockClear();
  unmount();
  expect(closeWhileConnected).toHaveBeenCalledExactlyOnceWith(true);
});

it("routes Escape to the innermost dialog only, including while dismissal is disabled", () => {
  const outer = vi.fn();
  const inner = vi.fn();
  function Example() {
    const [busy, setBusy] = useState(true);
    const [open, setOpen] = useState(false);
    return <Dialog title="Project" onClose={outer}>
      <Button onClick={() => setOpen(true)}>Open</Button>
      {open && <Dialog title="Confirm" closeLabel="Close" closeDisabled={busy}
        onClose={() => { inner(); setOpen(false); }}>
        <Button onClick={() => setBusy(false)}>Finish</Button>
      </Dialog>}
    </Dialog>;
  }
  render(<Example />);
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  cancel("Confirm");
  expect(inner).not.toHaveBeenCalled();
  expect(outer).not.toHaveBeenCalled();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Close" }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Finish" }));
  cancel("Confirm");
  expect(inner).toHaveBeenCalledOnce();
  expect(outer).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog", { name: "Confirm" })).toBeNull();
  cancel("Project");
  expect(outer).toHaveBeenCalledOnce();
});
