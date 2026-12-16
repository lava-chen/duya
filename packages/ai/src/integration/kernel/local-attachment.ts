import { AIError } from "../../core/errors.js";
import type { ContentBlock, ModelCompleteRequest } from "../../core/schema.js";

const PREFIX = "duya-attachment:";
const BYTE_BUDGET = 3 * 1024 * 1024;
const MAX_BLOCKS = 12;

export type ModelAttachmentResolver = (actorId: string, id: string) => Promise<{
  mimeType: string; base64: string; bytes: number;
}>;

export async function resolveLocalAttachments(
  request: ModelCompleteRequest, actorId: string | undefined, resolve?: ModelAttachmentResolver,
): Promise<ModelCompleteRequest> {
  if (!request.messages.some(message => message.content.some(block =>
    block.type === "blob_ref" && block.uri.startsWith(PREFIX)))) return request;
  if (!actorId || !resolve) throw new AIError("invalid_request", "Local attachments require a current Kernel and model provider. Restart Duya and retry.");

  // Give new user input priority over historical snapshots. Do not remove the
  // prior message/block; an explicit placeholder preserves the attachment reference.
  let remaining = BYTE_BUDGET;
  let count = MAX_BLOCKS;
  const messages = [...request.messages];
  let newestUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user" && message.content.some(block =>
      block.type === "text" || block.type === "blob_ref" || block.type === "image")) {
      newestUserIndex = i;
      break;
    }
  }
  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const message = messages[mi]!;
    const content = [...message.content];
    let changed = false;
    for (let bi = content.length - 1; bi >= 0; bi--) {
      const ref = content[bi]!;
      if (ref.type !== "blob_ref" || !ref.uri.startsWith(PREFIX)) continue;
      if (message.role !== "user") throw new AIError("invalid_request", "Local attachments must be in user messages.");
      const id = ref.uri.slice(PREFIX.length);
      const name = (typeof ref.name === "string" ? ref.name : "attachment").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160);
      const historical = mi !== newestUserIndex;
      const omit = (reason: string): ContentBlock => {
        if (!historical) throw new AIError("invalid_request", reason);
        return { type: "text", text: "[Earlier attachment omitted: " + name + ". " + reason + "]" };
      };
      changed = true;
      if (count <= 0 || (ref.bytes ?? 0) > remaining) {
        content[bi] = omit("Attachment request limit reached.");
        continue;
      }
      let snapshot: Awaited<ReturnType<ModelAttachmentResolver>>;
      try {
        if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("invalid key");
        snapshot = await resolve(actorId, id);
        if (snapshot.mimeType !== ref.mimeType || (ref.bytes !== undefined && ref.bytes !== snapshot.bytes)) throw new Error("metadata mismatch");
      } catch {
        content[bi] = omit("Attachment snapshot is unavailable in this session.");
        continue;
      }
      if (snapshot.bytes > remaining) {
        content[bi] = omit("Attachment request limit reached.");
        continue;
      }
      remaining -= snapshot.bytes;
      count--;
      content[bi] = snapshot.mimeType === "text/plain"
        ? { type: "text", text: (ref.pdfPreview ? "[User-attached PDF (extracted text only): " : "[User-attached file: ") + name + "]\n" + Buffer.from(snapshot.base64, "base64").toString("utf8") + "\n[End attachment]" }
        : { type: "image", url: "data:" + snapshot.mimeType + ";base64," + snapshot.base64, mimeType: snapshot.mimeType };
    }
    if (changed) messages[mi] = { ...message, content };
  }
  return { ...request, messages };
}
