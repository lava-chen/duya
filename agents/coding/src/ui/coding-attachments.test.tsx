/** @vitest-environment jsdom */
import React, { useContext } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { appendAttachments, AttachableSelection, CodingAttachmentDraftProvider, CodingAttachmentDrafts,
  CodingAttachments, ConversationQuoteTarget, DraftAttachments, uploadCodingAttachments } from "./coding-attachments";

afterEach(cleanup);

it("retains a source tag and uploads a snapshot without putting bytes in the message", async () => {
  const file = new File(["abc"], "notes.txt", { type: "text/plain" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => new Uint8Array([97, 98, 99]).buffer });
  const origin = { kind: "workspace_selection", path: "src/notes.txt" } as const;
  const [draft] = appendAttachments([], [file], false, origin);
  const id = "b".repeat(64);
  const put = vi.fn(async () => ({ id, mimeType: "text/plain", bytes: 3 }));
  const [ref] = await uploadCodingAttachments({ put, get: vi.fn() }, "actor", [draft!]);
  expect(put).toHaveBeenCalledExactlyOnceWith("actor", "text/plain", "YWJj");
  expect(ref).toMatchObject({ type: "blob_ref", uri: "duya-attachment:" + id, attachmentOrigin: origin });
  expect(JSON.stringify(ref)).not.toContain("YWJj");
  expect(() => appendAttachments([], [new File(["a"], "script.svg", { type: "image/svg+xml" })], false)).toThrow("PNG");
});

it("attaches only the selected file text to that actor's draft", async () => {
  function Inspect() {
    const drafts = useContext(CodingAttachmentDrafts);
    return <output data-testid="source">{JSON.stringify(drafts?.byScope.session?.drafts.map(draft => ({
      source: draft.origin, bytes: draft.file.size,
    })))}</output>;
  }
  render(<CodingAttachments.Provider value={{ put: vi.fn(), get: vi.fn() }}>
    <CodingAttachmentDraftProvider locale="en">
      <AttachableSelection actorId="session" origin={{ kind: "workspace_selection", path: "b.txt" }} name="b.txt">
        <pre><span aria-hidden="true">1</span><span data-testid="part">before SELECT after</span></pre>
      </AttachableSelection>
      <Inspect />
    </CodingAttachmentDraftProvider>
  </CodingAttachments.Provider>);
  const node = screen.getByTestId("part").firstChild!;
  const range = document.createRange();
  range.setStart(node, 7); range.setEnd(node, 13);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  fireEvent(document, new Event("selectionchange"));
  fireEvent.click(screen.getByRole("button", { name: "Attach selection" }));
  expect(screen.getByTestId("source").textContent).toBe(JSON.stringify([{
    source: { kind: "workspace_selection", path: "b.txt" }, bytes: 6,
  }]));
});

it("saves the original PDF for preview and gives the message only the extracted text reference", async () => {
  const file = new File(["%PDF-1.7"], "report.pdf", { type: "application/pdf" });
  const binary = new TextEncoder().encode("%PDF-1.7");
  Object.defineProperty(file, "arrayBuffer", { value: async () => binary.buffer });
  const [draft] = appendAttachments([], [file], false);
  const pdf = "a".repeat(64), modelText = "b".repeat(64);
  const put = vi.fn(async (_actor, mimeType, base64) => ({ id: mimeType === "application/pdf" ? pdf : modelText,
    mimeType, bytes: atob(base64).length }));
  const [ref] = await uploadCodingAttachments({ put, get: vi.fn() }, "actor", [draft!],
    new Map([[draft!.key, new TextEncoder().encode("[Page 1]\nRainfall")]]));
  expect(ref).toMatchObject({ uri: "duya-attachment:" + modelText, mimeType: "text/plain", name: "report.pdf",
    pdfPreview: { sha256: pdf, bytes: binary.length } });
  expect(put.mock.calls.map(call => call[1])).toEqual(["application/pdf", "text/plain"]);
});

it("adds only the selected excerpt to the current branch draft and lets the user edit and remove it", async () => {
  const focus = vi.fn();
  const put = vi.fn();
  function Inspect() {
    const port = useContext(CodingAttachmentDrafts)!;
    return <><output data-testid="drafts">{Object.keys(port.byScope).join(",")}</output>
      <DraftAttachments drafts={port.byScope.branch?.drafts ?? []}
        remove={key => port.remove("branch", key)} replaceText={(key, value) => port.replaceText("branch", key, value)} /></>;
  }
  render(<CodingAttachments.Provider value={{ put, get: vi.fn() }}>
    <CodingAttachmentDraftProvider locale="en">
      <ConversationQuoteTarget.Provider value={{ scope: "branch", disabled: false, focus }}>
        <AttachableSelection actorId="parent" origin={{ kind: "agent_reply_selection", entryId: "first" }} name="Agent selection.txt">
          <span data-testid="message">before exact excerpt after</span>
        </AttachableSelection>
      </ConversationQuoteTarget.Provider>
      <Inspect />
    </CodingAttachmentDraftProvider>
  </CodingAttachments.Provider>);
  const node = screen.getByTestId("message").firstChild!;
  const range = document.createRange();
  range.setStart(node, 7); range.setEnd(node, 20);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  fireEvent(document, new Event("selectionchange"));
  fireEvent.click(screen.getByRole("button", { name: "Add to conversation" }));
  expect(screen.getByTestId("drafts").textContent).toBe("branch");
  expect(focus).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "1 quote" }));
  expect(await screen.findByText("exact excerpt")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Edit quote" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Quote text" }), { target: { value: "shortened quote" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("shortened quote")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Delete this quote" }));
  expect(screen.queryByRole("button", { name: "1 quote" })).toBeNull();
  expect(put).not.toHaveBeenCalled();
});
