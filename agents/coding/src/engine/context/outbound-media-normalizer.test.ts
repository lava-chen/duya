import { describe, expect, it } from "vitest";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import {
  MAX_PROVIDER_IMAGE_ASPECT_RATIO,
  MIN_PROVIDER_IMAGE_EDGE_PX,
  normalizeOutboundMedia,
  parseImageDimensions,
} from "./outbound-media-normalizer.js";

function makePngBytes(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeGifBytes(width: number, height: number, version: "87a" | "89a" = "89a"): Uint8Array {
  const buf = Buffer.alloc(10);
  buf.write(`GIF${version}`, 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeJpegBytes(width: number, height: number, sofMarker = 0xc0): Uint8Array {
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 segment to skip
    0xff, sofMarker, 0x00, 0x0b, 0x08, // length=11, precision=8
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02,
    0xff, 0xd9, // EOI
  ]);
}

function makeWebpVp8xBytes(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

function makeWebpVp8Bytes(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function makeWebpVp8lBytes(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const w = width - 1;
  const h = height - 1;
  const packed = (w & 0x3fff) | ((h & 0x3fff) << 14);
  buf.writeUInt32LE(packed >>> 0, 21);
  return buf;
}

function toDataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

describe("parseImageDimensions", () => {
  it("parses PNG, GIF, JPEG (SOF0/SOF1/SOF2), and WebP (VP8X/VP8/VP8L)", () => {
    expect(parseImageDimensions(makePngBytes(320, 240))).toEqual({ width: 320, height: 240 });
    expect(parseImageDimensions(toDataUrl("image/png", makePngBytes(64, 48)))).toEqual({ width: 64, height: 48 });
    expect(parseImageDimensions(makeGifBytes(120, 80, "87a"))).toEqual({ width: 120, height: 80 });
    expect(parseImageDimensions(makeGifBytes(160, 90, "89a"))).toEqual({ width: 160, height: 90 });
    expect(parseImageDimensions(makeJpegBytes(800, 600, 0xc0))).toEqual({ width: 800, height: 600 });
    expect(parseImageDimensions(makeJpegBytes(1024, 768, 0xc1))).toEqual({ width: 1024, height: 768 });
    expect(parseImageDimensions(makeJpegBytes(1920, 1080, 0xc2))).toEqual({ width: 1920, height: 1080 });
    expect(parseImageDimensions(makeWebpVp8xBytes(512, 256))).toEqual({ width: 512, height: 256 });
    expect(parseImageDimensions(makeWebpVp8Bytes(640, 480))).toEqual({ width: 640, height: 480 });
    expect(parseImageDimensions(makeWebpVp8lBytes(300, 150))).toEqual({ width: 300, height: 150 });
  });

  it("returns undefined for unknown, truncated, or non-data-URL inputs", () => {
    expect(parseImageDimensions("https://example.com/a.png")).toBeUndefined();
    expect(parseImageDimensions("data:image/png;base64,BAD")).toBeUndefined();
    expect(parseImageDimensions(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(parseImageDimensions(makePngBytes(0, 10))).toBeUndefined();
  });
});

describe("normalizeOutboundMedia", () => {
  it("exports expected provider threshold constants", () => {
    expect(MIN_PROVIDER_IMAGE_EDGE_PX).toBe(8);
    expect(MAX_PROVIDER_IMAGE_ASPECT_RATIO).toBe(200);
  });

  it("removes orphan tool_result blocks and drops emptied messages without mutating input", () => {
    const request: ModelCompleteRequest = {
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "orphan_1", ok: true, content: "stale" }],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "live_1", name: "read", input: {} }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "live_1", ok: true, content: "ok" },
            { type: "tool_result", toolUseId: "orphan_2", ok: false, content: "gone" },
          ],
        },
      ],
    };

    const result = normalizeOutboundMedia(request, { profile: "gpt-5" });
    expect(result.removedOrphanToolResults).toBe(2);
    expect(result.omittedDegenerateImages).toBe(0);
    expect(result.omittedExcessImages).toBe(0);
    expect(result.request.messages).toHaveLength(2);
    expect(result.request.messages[1]!.content).toEqual([
      { type: "tool_result", toolUseId: "live_1", ok: true, content: "ok" },
    ]);
    // Original request remains untouched.
    expect(request.messages).toHaveLength(3);
    expect(request.messages[2]!.content).toHaveLength(2);
  });

  it("replaces degenerate images and oldest excess images for non-prefix-bound profiles", () => {
    const tinyPng = toDataUrl("image/png", makePngBytes(4, 32));
    const extremeRatioPng = toDataUrl("image/png", makePngBytes(2000, 9));
    const good1 = toDataUrl("image/png", makePngBytes(100, 100));
    const good2 = toDataUrl("image/png", makePngBytes(200, 150));
    const unknown = "data:image/png;base64,BAD";

    const request: ModelCompleteRequest = {
      messages: [
        {
          role: "user",
          content: [
            { type: "image", url: tinyPng, mimeType: "image/png" },
            { type: "image", url: extremeRatioPng, mimeType: "image/png" },
            { type: "image", url: good1, mimeType: "image/png" },
            { type: "image", url: good2, mimeType: "image/png" },
            { type: "image", url: unknown, mimeType: "image/png" },
          ],
        },
      ],
    };

    const result = normalizeOutboundMedia(request, { profile: "gpt-5", maxImagesPerRequest: 2 });
    expect(result.omittedDegenerateImages).toBe(2);
    expect(result.omittedExcessImages).toBe(1);
    const content = result.request.messages[0]!.content;
    expect(content[0]!.type).toBe("text");
    expect(content[1]!.type).toBe("text");
    expect(content[2]!.type).toBe("text"); // oldest remaining image dropped by cap
    expect(content[3]).toEqual({ type: "image", url: good2, mimeType: "image/png" });
    expect(content[4]).toEqual({ type: "image", url: unknown, mimeType: "image/png" });
    // Original request is never mutated.
    expect(request.messages[0]!.content.every((b) => b.type === "image")).toBe(true);
  });

  it("skips degenerate and excess image rewrites for prefix-bound Claude/Anthropic profiles", () => {
    const tinyPng = toDataUrl("image/png", makePngBytes(2, 2));
    const goodPng = toDataUrl("image/png", makePngBytes(100, 100));
    const request: ModelCompleteRequest = {
      messages: [
        {
          role: "user",
          content: [
            { type: "image", url: tinyPng, mimeType: "image/png" },
            { type: "image", url: goodPng, mimeType: "image/png" },
            { type: "tool_result", toolUseId: "orphan", ok: true, content: "stale" },
          ],
        },
      ],
    };

    const result = normalizeOutboundMedia(request, { profile: "claude-sonnet-4", maxImagesPerRequest: 1 });
    expect(result.omittedDegenerateImages).toBe(0);
    expect(result.omittedExcessImages).toBe(0);
    expect(result.removedOrphanToolResults).toBe(1);
    expect(result.request.messages[0]!.content.map((b) => b.type)).toEqual(["image", "image"]);
  });
});
