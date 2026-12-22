/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImageHoverPreview } from "./image-hover-preview";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function mockViewport() {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1024);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(768);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(40, 200, 32, 32);
  });
}

it("shows image, label, and meta on hover/focus, wires aria-describedby, and dismisses on Escape", async () => {
  mockViewport();
  render(
    <div data-duya-shell>
      <ImageHoverPreview src="data:image/png;base64,AAAA" alt="Map preview" label="Read · map.png" meta="3 of 4">
        {descriptionId => <button type="button" aria-describedby={descriptionId}>Thumb</button>}
      </ImageHoverPreview>
    </div>,
  );
  const trigger = screen.getByRole("button", { name: "Thumb" });
  expect(screen.queryByRole("tooltip")).toBeNull();

  fireEvent.focus(trigger);
  const tip = await screen.findByRole("tooltip");
  expect(trigger.getAttribute("aria-describedby")).toBe(tip.id);
  expect(within(tip).getByRole("img", { name: "Map preview" }).getAttribute("src")).toBe("data:image/png;base64,AAAA");
  expect(within(tip).getByText("Read · map.png")).toBeTruthy();
  expect(within(tip).getByText("3 of 4")).toBeTruthy();

  fireEvent.keyDown(trigger, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
});

it("suppresses the floating preview when disabled or src is missing", () => {
  const { rerender } = render(
    <ImageHoverPreview src="data:image/png;base64,AAAA" alt="Map" label="Map" disabled>
      {descriptionId => <button type="button" aria-describedby={descriptionId}>Disabled</button>}
    </ImageHoverPreview>,
  );
  fireEvent.focus(screen.getByRole("button", { name: "Disabled" }));
  fireEvent.mouseEnter(screen.getByRole("button", { name: "Disabled" }));
  expect(screen.queryByRole("tooltip")).toBeNull();

  rerender(
    <ImageHoverPreview alt="Map" label="Map">
      {descriptionId => <button type="button" aria-describedby={descriptionId}>Missing</button>}
    </ImageHoverPreview>,
  );
  fireEvent.focus(screen.getByRole("button", { name: "Missing" }));
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("portals the preview into an open dialog's top layer", async () => {
  mockViewport();
  render(
    <div data-duya-shell>
      <dialog open>
        <ImageHoverPreview src="data:image/png;base64,AAAA" alt="Inside dialog" label="figure.png">
          {descriptionId => <button type="button" aria-describedby={descriptionId}>Preview</button>}
        </ImageHoverPreview>
      </dialog>
    </div>,
  );
  const trigger = screen.getByRole("button", { name: "Preview" });
  fireEvent.focus(trigger);
  const tip = await screen.findByRole("tooltip");
  expect(tip.closest("dialog")).toBe(screen.getByRole("dialog"));
});
