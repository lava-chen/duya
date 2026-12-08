/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { activateUi, UiSessionTimeline } from "../../workbench/runtime/activation";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "../../../protocol.js";
import { CodingAttachments } from "../../coding-attachments";
import { createInitialProjection } from "../../../presentation/projection";

afterEach(cleanup);

it("renders headings and code in user messages through the same markdown service", () => {
  const projection = createInitialProjection("user-markdown", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = [{ actor_id: projection.actorId, entry_id: "m", entry_seq: 1, parent_id: null, created_at_ms: 1,
    kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [
      { type: "text", text: "## My plan\n\n**Important** detail.\n\n```sh\necho sample\n```" },
    ] },
  }];
  const { container } = render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  expect(screen.getByRole("heading", { name: "My plan" })).toBeTruthy();
  expect(container.querySelector("strong")?.textContent).toBe("Important");
  expect(screen.getByText("echo sample").closest("code")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});

it("loads saved image previews above the text without opening ordinary files or mixing actors", async () => {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  }
  const projection = createInitialProjection("attached", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const png = "a".repeat(64), jpg = "b".repeat(64), txt = "c".repeat(64);
  const blob = (id: string, name: string, mimeType: string) => ({ type: "blob_ref", uri: `duya-attachment:${id}`, name, mimeType, bytes: 3 });
  projection.entries = [{
    actor_id: "attached", entry_id: "msg", entry_seq: 1, parent_id: null, created_at_ms: 1,
    kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [
      { type: "text", text: "Compare these" }, blob(png, "first.png", "image/png"),
      blob(jpg, "second.jpg", "image/jpeg"), blob(txt, "notes.txt", "text/plain"),
    ] },
  }];
  const get = vi.fn(async (_actor: string, id: string) => ({
    id, mimeType: id === png ? "image/png" : id === jpg ? "image/jpeg" : "text/plain", base64: "YWJj", bytes: 3,
  }));
  render(<CodingAttachments.Provider value={{ get, put: vi.fn() }}>
    <UiSessionTimeline projection={projection} activated={activateUi({})} />
  </CodingAttachments.Provider>);
  const group = screen.getByRole("group", { name: "Message attachments" });
  expect(group.compareDocumentPosition(screen.getByText("Compare these")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await waitFor(() => expect(group.querySelectorAll("img")).toHaveLength(2));
  expect(get.mock.calls).toEqual([["attached", png], ["attached", jpg]]);
  fireEvent.click(within(group).getByRole("button", { name: "Preview first.png" }));
  expect(within(screen.getByRole("dialog", { name: "first.png" })).getByRole("img", { name: "first.png" })).toBeTruthy();
  expect(get).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Preview notes.txt" }));
  expect(await screen.findByText("abc")).toBeTruthy();
  expect(get).toHaveBeenLastCalledWith("attached", txt);
});
