/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImageLightbox } from "./image-lightbox";

afterEach(cleanup);

function ensureDialog() {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  }
}

it("renders a frameless dark-scrim dialog, closes on backdrop/Escape/close button, and ignores image clicks", () => {
  ensureDialog();
  const onClose = vi.fn();
  render(
    <ImageLightbox
      src="data:image/png;base64,AAAA"
      alt="Station map"
      closeLabel="Close preview"
      onClose={onClose}
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Station map" });
  expect(dialog.classList.contains("duya-image-lightbox")).toBe(true);
  const img = within(dialog).getByRole("img", { name: "Station map" });

  fireEvent.click(img);
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.click(dialog);
  expect(onClose).toHaveBeenCalledTimes(1);

  fireEvent.click(within(dialog).getByRole("button", { name: "Close preview" }));
  expect(onClose).toHaveBeenCalledTimes(2);

  dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(onClose).toHaveBeenCalledTimes(3);
});

it("supports Prev/Next buttons, counter pill, and ArrowLeft/ArrowRight navigation", () => {
  ensureDialog();
  const onPrev = vi.fn();
  const onNext = vi.fn();
  render(
    <ImageLightbox
      src="data:image/png;base64,AAAA"
      alt="Figure 2"
      title="Figure 2"
      closeLabel="Close preview"
      onClose={vi.fn()}
      counter="2 of 4"
      onPrev={onPrev}
      onNext={onNext}
      prevLabel="Previous image"
      nextLabel="Next image"
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Figure 2" });
  expect(within(dialog).getByText("2 of 4")).toBeTruthy();

  fireEvent.click(within(dialog).getByRole("button", { name: "Previous image" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  expect(onPrev).toHaveBeenCalledTimes(2);
  expect(onNext).toHaveBeenCalledTimes(2);
});
