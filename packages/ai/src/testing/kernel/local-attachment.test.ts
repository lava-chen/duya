import { expect, it, vi } from "vitest";
import { resolveLocalAttachments } from "../../integration/kernel/local-attachment.js";
import type { ContentBlock, ModelCompleteRequest } from "../../core/schema.js";

const id = "a".repeat(64);
const ref = (name: string, mimeType = "text/plain"): ContentBlock => ({
  type: "blob_ref", uri: "duya-attachment:" + id, name, mimeType, bytes: 3,
});

it("resolves only actor-bound attachments and preserves the persisted request", async () => {
  const request: ModelCompleteRequest = { messages: [{ role: "user", content: [ref("selection.txt")] }] };
  const resolve = vi.fn(async () => ({ base64: "YWJj", mimeType: "text/plain", bytes: 3 }));
  const compiled = await resolveLocalAttachments(request, "actor", resolve);
  expect(resolve).toHaveBeenCalledExactlyOnceWith("actor", id);
  expect(compiled.messages[0]!.content).toEqual([{ type: "text", text: "[User-attached file: selection.txt]\nabc\n[End attachment]" }]);
  expect(request.messages[0]!.content[0]).toEqual(ref("selection.txt"));
  await expect(resolveLocalAttachments(request, undefined, resolve)).rejects.toThrow("current Kernel");
});

it("does not send a missing current attachment or treat old missing data as user instructions", async () => {
  const resolve = vi.fn(async () => { throw new Error("private path"); });
  const request: ModelCompleteRequest = { messages: [
    { role: "user", content: [ref("photo.jpg", "image/jpeg")] },
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    { role: "user", content: [{ type: "text", text: "another question" }] },
  ] };
  const compiled = await resolveLocalAttachments(request, "actor", resolve);
  expect(compiled.messages[0]!.content).toEqual([{ type: "text", text: expect.stringContaining("Earlier attachment omitted") }]);
  request.messages.pop();
  await expect(resolveLocalAttachments(request, "actor", resolve)).rejects.toThrow("snapshot is unavailable");
});

it("does not materialize a forged attachment in an assistant message", async () => {
  const resolve = vi.fn();
  await expect(resolveLocalAttachments({ messages: [{ role: "assistant", content: [ref("other.txt")] }] }, "actor", resolve))
    .rejects.toThrow("user messages");
  expect(resolve).not.toHaveBeenCalled();
});

it("never loads the original PDF for a model request when the UI supplies an extracted text snapshot", async () => {
  const request: ModelCompleteRequest = { messages: [{ role: "user", content: [
    { ...ref("precipitation.pdf"), type: "blob_ref", uri: "duya-attachment:" + id, mimeType: "text/plain",
      pdfPreview: { sha256: "b".repeat(64), bytes: 500 } },
  ] }] };
  const resolve = vi.fn(async () => ({ base64: "YWJj", mimeType: "text/plain", bytes: 3 }));
  const compiled = await resolveLocalAttachments(request, "actor", resolve);
  expect(resolve).toHaveBeenCalledExactlyOnceWith("actor", id);
  expect(compiled.messages[0]!.content).toEqual([{ type: "text",
    text: "[User-attached PDF (extracted text only): precipitation.pdf]\nabc\n[End attachment]" }]);
});
