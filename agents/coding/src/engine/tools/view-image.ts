import type { CodingControlState } from "../../protocol.js";
import { boundedImageDimensions, MAX_VIEW_IMAGE_BYTES, MAX_VIEW_IMAGES_PER_REQUEST, VIEW_IMAGE_TOOL, type ViewImageMime, type ViewImageReceipt } from "../../wire/view-image.js";
import { isCancelledError, type ToolDefinition, type ToolInvokeContext } from "../shared.js";
import { readCapability } from "./filesystem.js";
import { mountAllows } from "./registry.js";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function rasterHeader(bytes: Buffer): { mimeType: ViewImageMime; width: number; height: number } {
  const tag = (offset: number, value: string) => bytes.subarray(offset, offset + value.length).equals(Buffer.from(value));
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    && bytes.readUInt32BE(8) === 13 && tag(12, "IHDR") &&
    bytes.readUInt32BE(bytes.length - 12) === 0 && tag(bytes.length - 8, "IEND")) {
    return { mimeType: "image/png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) {
    let pos = 2;
    while (pos + 4 <= bytes.length && bytes[pos++] === 0xff) {
      while (bytes[pos] === 0xff) pos++;
      const marker = bytes[pos++];
      if (marker === undefined || marker === 0xda || marker === 0xd9 || pos + 2 > bytes.length) break;
      const size = bytes.readUInt16BE(pos);
      if (size < 2 || pos + size > bytes.length) break;
      if (JPEG_SOF.has(marker) && size >= 8) {
        return { mimeType: "image/jpeg", width: bytes.readUInt16BE(pos + 5), height: bytes.readUInt16BE(pos + 3) };
      }
      pos += size;
    }
  }
  if (bytes.length >= 25 && tag(0, "RIFF") && tag(8, "WEBP") && bytes.readUInt32LE(4) + 8 === bytes.length) {
    const length = bytes.readUInt32LE(16);
    if (20 + length + (length % 2) <= bytes.length) {
      if (tag(12, "VP8X") && length === 10 && (bytes[20]! & 2) === 0) {
        return { mimeType: "image/webp", width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
      }
      if (tag(12, "VP8L") && length >= 5 && bytes[20] === 0x2f) {
        const flags = bytes.readUInt32LE(21);
        return { mimeType: "image/webp", width: (flags & 0x3fff) + 1, height: ((flags >>> 14) & 0x3fff) + 1 };
      }
      if (tag(12, "VP8 ") && length >= 10 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
        return { mimeType: "image/webp", width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      }
    }
  }
  throw new Error("Unsupported or incomplete image. Use PNG, JPEG, or non-animated WebP; SVG, GIF, and PDF are not supported.");
}

function normalizeImage(reply: Pick<Awaited<ReturnType<ToolInvokeContext["kernel"]["invoke"]>>, "output">): { ok: boolean; output: ViewImageReceipt | null; error?: string } {
  try {
    const out = reply.output;
    if (!out || typeof out !== "object" || Array.isArray(out) || out.encoding !== "base64" ||
        typeof out.data !== "string" || typeof out.bytes_read !== "number" || !Number.isSafeInteger(out.bytes_read) ||
        typeof out.total_size !== "number" || !Number.isSafeInteger(out.total_size)) {
      throw new Error("The file worker returned an invalid image payload.");
    }
    if (out.eof !== true || out.total_size > MAX_VIEW_IMAGE_BYTES || out.bytes_read > MAX_VIEW_IMAGE_BYTES) {
      throw new Error("Image exceeds 512 KiB. Make a smaller copy or crop the part that matters.");
    }
    if (out.bytes_read < 1 || out.total_size !== out.bytes_read || out.data.length !== 4 * Math.ceil(out.bytes_read / 3)) {
      throw new Error("Image changed during the read or returned incomplete bytes. Try again.");
    }
    const bytes = Buffer.from(out.data, "base64");
    if (bytes.length !== out.bytes_read || bytes.toString("base64") !== out.data) throw new Error("Invalid image encoding.");
    const header = rasterHeader(bytes);
    if (!boundedImageDimensions(header.width, header.height)) throw new Error("Image dimensions exceed the limit (8192 per side and 16 megapixels total).");
    return { ok: true, output: { kind: "coding.view_image", ...header, bytes: bytes.length, base64: out.data } };
  } catch (error) {
    return { ok: false, output: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export function createViewImageTool(): ToolDefinition {
  return {
    capability: readCapability,
    readOnly: true,
    normalizeTrapResult: normalizeImage,
    definition: {
      name: VIEW_IMAGE_TOOL,
      description: "Inspect a local workspace screenshot, raster diagram, or photo as an image, not as text. Use a vision-capable model. Accepts PNG, JPEG, or still WebP up to 512 KiB; use a cropped or resized copy for larger files. No URLs.",
      inputSchema: {
        type: "object", required: ["path"], additionalProperties: false,
        properties: { path: { type: "string", minLength: 2, maxLength: 1024, description: "Absolute authorized workspace path, e.g. /workspace/screenshot.png" } },
      },
    },
    async execute(input, ctx) {
      try {
        const path = input.path;
        if (Object.keys(input).length !== 1 || typeof path !== "string" || path.length < 2 || path.length > 1024 ||
          !path.startsWith("/") || path.startsWith("//") || /[\u0000-\u001f\\]/u.test(path) || path.split("/").includes("..")) {
          throw new Error("path must be an absolute authorized workspace path, without traversal or a URL.");
        }
        if ((ctx.mounts || ctx.workspace) && !mountAllows(ctx.mounts ?? [], ctx.workspace, path, false)) {
          throw new Error("Image path is not mounted in the current workspace.");
        }
        const calls = (ctx.controlState as CodingControlState | undefined)?.pendingToolCalls;
        const order = calls?.filter(call => call.toolName === VIEW_IMAGE_TOOL).findIndex(call => call.toolCallId === ctx.toolCallId);
        if (order !== undefined && order >= MAX_VIEW_IMAGES_PER_REQUEST) {
          throw new Error("At most two images may be requested per model step. Inspect the remaining files in a later step.");
        }
        const args = { path, max_bytes: MAX_VIEW_IMAGE_BYTES, encoding: "base64" };
        // Separate the file receipt key from a Coding tool-result key: crash
        // recovery must still validate the kernel receipt rather than replay raw bytes.
        const idempotencyKey = ctx.idempotencyKey + ":image";
        const reply = await ctx.kernel.invoke("/fs", "read", args, {
          idempotencyKey, onTrap: "return_pending", onStart: ctx.onStart, signal: ctx.abortSignal,
        });
        if (reply.effect_status === "trap_pending" && reply.trap_id) {
          return { kind: "trap_pending", callId: reply.call_id, trapId: reply.trap_id, idempotencyKey, resource: "/fs", action: "read", args };
        }
        return { kind: "done", callId: reply.call_id, ...normalizeImage(reply) };
      } catch (error) {
        if (isCancelledError(error) || ctx.abortSignal?.aborted) throw error;
        return { kind: "done", ok: false, output: null, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
