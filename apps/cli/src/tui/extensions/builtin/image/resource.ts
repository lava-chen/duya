import { open } from "node:fs/promises";
import { MarkdownBlockCache } from "../../../rendering/cache.js";
import { isLinkTarget, type LinkTarget } from "../../../links/target.js";

export interface ImageResource { data: string; bytes: number; mime: "image/png" | "image/jpeg" | "image/gif"; width: number; height: number }
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function imageDimensions(bytes: Uint8Array): Pick<ImageResource, "width" | "height" | "mime"> | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && b.toString("ascii", 12, 16) === "IHDR") {
    return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 10 && /GIF8[79]a/.test(b.toString("ascii", 0, 6))) return { mime: "image/gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 4 && b[0] === 255 && b[1] === 216) {
    let at = 2;
    while (at + 3 < b.length) {
      if (b[at++] !== 255) break;
      while (b[at] === 255) at++;
      const marker = b[at++];
      if (marker === 217 || marker === 218) break;
      if (marker === 1 || marker >= 208 && marker <= 215) continue;
      if (at + 2 > b.length) break;
      const length = b.readUInt16BE(at);
      if (length < 2 || at + length > b.length) break;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && length >= 7) {
        return { mime: "image/jpeg", height: b.readUInt16BE(at + 3), width: b.readUInt16BE(at + 5) };
      }
      at += length;
    }
  }
  return undefined;
}

export function decodeImage(bytes: Uint8Array): ImageResource {
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("Image exceeds the 5 MiB preview limit");
  const dimensions = imageDimensions(bytes);
  if (!dimensions) throw new Error("Preview supports PNG, JPEG and GIF images");
  if (!dimensions.width || !dimensions.height || dimensions.width * dimensions.height > 40_000_000) throw new Error("Image dimensions exceed the preview limit");
  return { ...dimensions, bytes: bytes.byteLength, data: Buffer.from(bytes).toString("base64") };
}

export class ImageResources {
  private cache = new MarkdownBlockCache<ImageResource>(12, 16 * 1024 * 1024);
  async load(target: LinkTarget, signal?: AbortSignal): Promise<ImageResource> {
    if (!isLinkTarget(target)) throw new Error("Invalid image target");
    signal?.throwIfAborted();
    // Local files can be rewritten between clicks; only remote resources are cached.
    const cached = target.kind === "web" ? this.cache.get(target.href) : undefined;
    if (cached) return cached;
    let bytes: Uint8Array;
    if (target.kind === "file") {
      const file = await open(target.path, "r");
      try {
        if (!(await file.stat()).isFile()) throw new Error("Image target is not a regular file");
        const buffer = Buffer.alloc(MAX_IMAGE_BYTES + 1);
        let offset = 0;
        while (offset < buffer.length) {
          signal?.throwIfAborted();
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        bytes = buffer.subarray(0, offset);
      } finally { await file.close(); }
    } else {
      if (!/^https?:/.test(target.href)) throw new Error("Image source must use HTTP or HTTPS");
      const timeout = AbortSignal.timeout(8000);
      const response = await fetch(target.href, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Image request failed (${response.status})`); }
      if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) { await response.body?.cancel(); throw new Error("Image exceeds the 5 MiB preview limit"); }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Empty image response");
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          length += next.value.length;
          if (length > MAX_IMAGE_BYTES) throw new Error("Image exceeds the 5 MiB preview limit");
          chunks.push(next.value);
        }
      } finally { await reader.cancel(); }
      bytes = Buffer.concat(chunks);
    }
    signal?.throwIfAborted();
    const resource = decodeImage(bytes);
    if (target.kind === "web") this.cache.set(target.href, resource, resource.data.length * 2);
    return resource;
  }
  clear(): void { this.cache.clear(); }
}
