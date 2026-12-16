/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { activateUi, UiSessionTimeline } from "../../workbench/runtime/activation";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "../../../protocol.js";
import { CodingAttachments } from "../../coding-attachments";
import { createInitialProjection } from "../../../presentation/projection";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("renders headings and code in user messages through the same markdown service", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { platform: navigator.platform, userAgent: navigator.userAgent, clipboard: { writeText } });
  const projection = createInitialProjection("user-markdown", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = [{ actor_id: projection.actorId, entry_id: "m", entry_seq: 1, parent_id: null, created_at_ms: 1,
    kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [
      { type: "text", text: "## My plan\n\n**Important** detail.\n\n```sh\necho sample\n```" },
    ] },
  }];
  const { container } = render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  expect(screen.getByRole("heading", { name: "My plan" })).toBeTruthy();
  expect(container.querySelector("strong")?.textContent).toBe("Important");
  const code = container.querySelector("pre code");
  expect(code?.textContent).toBe("echo sample");
  expect(code?.querySelector(".hljs-built_in")?.textContent).toBe("echo");
  fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
  await screen.findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledWith("echo sample");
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
  const bubble = screen.getByText("Compare these").closest("[data-duya-user-bubble]");
  expect(bubble).toBeTruthy();
  expect(group.parentElement).toBe(bubble?.parentElement);
  expect(bubble?.contains(group)).toBe(false);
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


it("renders attachment-only messages without an empty bubble, and saved quotes as a single-line preview", async () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const imageId = "d".repeat(64), quoteId = "e".repeat(64);
  projection.entries = [
    { actor_id: "actor", entry_id: "p", entry_seq: 1, parent_id: null, created_at_ms: 1,
      kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [
        { type: "blob_ref", uri: `duya-attachment:${imageId}`, mimeType: "image/png", name: "only.png", bytes: 3 },
      ] }},
    { actor_id: "actor", entry_id: "q", entry_seq: 2, parent_id: "p", created_at_ms: 2,
      kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [
        { type: "blob_ref", uri: `duya-attachment:${quoteId}`, mimeType: "text/plain", name: "User selection.txt",
          attachmentOrigin: { kind: "user_message_selection", entryId: "original" } },
        { type: "text", text: "Use this excerpt" },
      ] }},
  ];
  const get = vi.fn(async (_: string, id: string) => {
    const text = id === imageId ? "abc" : "Selected paragraph\nwith a new line";
    return { id, mimeType: id === imageId ? "image/png" : "text/plain", base64: btoa(text), bytes: text.length };
  });
  const { container } = render(<CodingAttachments.Provider value={{ get, put: vi.fn() }}>
    <UiSessionTimeline projection={projection} activated={activateUi({})} />
  </CodingAttachments.Provider>);
  const imageOnly = container.querySelector("#duya-coding-message-p")!;
  expect(imageOnly.querySelector("[data-duya-user-bubble]")).toBeNull();
  expect(within(imageOnly as HTMLElement).getByRole("button", { name: "Preview only.png" })).toBeTruthy();
  const quote = await screen.findByText("Selected paragraph with a new line");
  const reply = screen.getByText("Use this excerpt");
  expect(quote.closest("[data-duya-user-attachments]")?.parentElement).toBe(reply.closest("[data-duya-user-bubble]")?.parentElement);
  fireEvent.click(screen.getByRole("button", { name: "Preview User selection.txt" }));
  expect(await screen.findByRole("dialog", { name: "User selection.txt" })).toBeTruthy();
});
