import type { ContentBlock, ModelCompleteRequest, ModelMessage } from "@duya/ai/schema";
import { hasThinkingPrefixBinding } from "./prefix-binding.js";

export const MIN_PROVIDER_IMAGE_EDGE_PX = 8;
export const MAX_PROVIDER_IMAGE_ASPECT_RATIO = 200;

const BASE64_DATA_URL_RE = /^data:[^;,\s]*;base64,([A-Za-z0-9+/=\s]+)$/i;

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface NormalizeOutboundMediaOptions {
  profile: string;
  maxImagesPerRequest?: number;
}

export interface NormalizeOutboundMediaResult {
  request: ModelCompleteRequest;
  removedOrphanToolResults: number;
  omittedDegenerateImages: number;
  omittedExcessImages: number;
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUInt24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!
  );
}

function validDimensions(width: number, height: number): ImageDimensions | undefined {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  return { width, height };
}

function parsePngDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  // PNG signature (8 bytes) + length (4) + "IHDR" (4) + width (4) + height (4).
  if (bytes.length < 24) return undefined;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return undefined;
  }
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return undefined;
  }
  return validDimensions(readUInt32BE(bytes, 16), readUInt32BE(bytes, 20));
}

function parseGifDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 10) return undefined;
  // "GIF87a" or "GIF89a"
  if (
    bytes[0] !== 0x47 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x38 ||
    (bytes[4] !== 0x37 && bytes[4] !== 0x39) ||
    bytes[5] !== 0x61
  ) {
    return undefined;
  }
  return validDimensions(readUInt16LE(bytes, 6), readUInt16LE(bytes, 8));
}

function parseJpegDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    // Skip any fill 0xFF bytes preceding the marker code.
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset++]!;

    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

    if (offset + 2 > bytes.length) return undefined;
    const segmentLength = readUInt16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return undefined;

    // SOF0 (baseline), SOF1 (extended sequential), SOF2 (progressive).
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segmentLength < 7) return undefined;
      const height = readUInt16BE(bytes, offset + 3);
      const width = readUInt16BE(bytes, offset + 5);
      return validDimensions(width, height);
    }

    offset += segmentLength;
  }
  return undefined;
}

function parseWebpDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 25) return undefined;
  // "RIFF" .... "WEBP"
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return undefined;
  }

  const c0 = bytes[12];
  const c1 = bytes[13];
  const c2 = bytes[14];
  const c3 = bytes[15];
  if (c0 !== 0x56 || c1 !== 0x50 || c2 !== 0x38) return undefined;

  // "VP8X" extended header
  if (c3 === 0x58) {
    if (bytes.length < 30) return undefined;
    return validDimensions(readUInt24LE(bytes, 24) + 1, readUInt24LE(bytes, 27) + 1);
  }
  // "VP8 " lossy bitstream
  if (c3 === 0x20) {
    if (bytes.length < 30) return undefined;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    const width = readUInt16LE(bytes, 26) & 0x3fff;
    const height = readUInt16LE(bytes, 28) & 0x3fff;
    return validDimensions(width, height);
  }
  // "VP8L" lossless bitstream
  if (c3 === 0x4c) {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return undefined;
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = (b0 | ((b1 & 0x3f) << 8)) + 1;
    const height = ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) + 1;
    return validDimensions(width, height);
  }
  return undefined;
}

/**
 * Parses pixel dimensions from a base64 data URL or raw image bytes for PNG,
 * GIF, JPEG (SOF0/SOF1/SOF2), and WebP (VP8X/VP8/VP8L). Returns `undefined`
 * when the input is not a recognized inline image header.
 */
export function parseImageDimensions(dataUrlOrBytes: string | Uint8Array): ImageDimensions | undefined {
  let bytes: Uint8Array;
  if (typeof dataUrlOrBytes === "string") {
    const match = BASE64_DATA_URL_RE.exec(dataUrlOrBytes);
    if (!match) return undefined;
    bytes = Buffer.from(match[1]!.replace(/\s+/g, ""), "base64");
  } else {
    bytes = dataUrlOrBytes;
  }
  if (bytes.length === 0) return undefined;
  return (
    parsePngDimensions(bytes) ??
    parseGifDimensions(bytes) ??
    parseJpegDimensions(bytes) ??
    parseWebpDimensions(bytes)
  );
}

function isDegenerateImage(dims: ImageDimensions): boolean {
  const minEdge = Math.min(dims.width, dims.height);
  const maxEdge = Math.max(dims.width, dims.height);
  return minEdge < MIN_PROVIDER_IMAGE_EDGE_PX || maxEdge / minEdge > MAX_PROVIDER_IMAGE_ASPECT_RATIO;
}

function degenerateImagePlaceholder(dims: ImageDimensions): ContentBlock {
  return {
    type: "text",
    text: `[Image omitted: unsupported dimensions ${dims.width}x${dims.height}px (min edge ${MIN_PROVIDER_IMAGE_EDGE_PX}px, max aspect ratio ${MAX_PROVIDER_IMAGE_ASPECT_RATIO}:1)]`,
  };
}

function excessImagePlaceholder(maxImages: number): ContentBlock {
  return {
    type: "text",
    text: `[Image omitted: exceeded max ${maxImages} images per request; oldest image dropped from outbound view]`,
  };
}

/**
 * Normalizes an outbound model request without mutating the input:
 * 1. Drops orphan `tool_result` blocks whose `toolUseId` has no preceding `tool_use`.
 * 2. Replaces degenerate images and oldest excess images beyond `maxImagesPerRequest`
 *    with descriptive placeholders — skipped for prefix-bound Claude/Anthropic models
 *    so signed thinking prefixes stay intact until compaction handles them.
 */
export function normalizeOutboundMedia(
  request: ModelCompleteRequest,
  options: NormalizeOutboundMediaOptions,
): NormalizeOutboundMediaResult {
  const seenToolUseIds = new Set<string>();
  const skipImageRewrite = hasThinkingPrefixBinding(options.profile);

  let removedOrphanToolResults = 0;
  let omittedDegenerateImages = 0;
  let omittedExcessImages = 0;
  let changed = false;

  const workingMessages: ModelMessage[] = [];
  for (const message of request.messages) {
    let messageChanged = false;
    const nextContent: ContentBlock[] = [];
    for (const block of message.content) {
      if (block.type === "tool_use") {
        seenToolUseIds.add(block.id);
        nextContent.push(block);
        continue;
      }
      if (block.type === "tool_result") {
        if (!seenToolUseIds.has(block.toolUseId)) {
          removedOrphanToolResults++;
          messageChanged = true;
          changed = true;
          continue;
        }
        nextContent.push(block);
        continue;
      }
      if (block.type === "image" && !skipImageRewrite) {
        const dims = parseImageDimensions(block.url);
        if (dims && isDegenerateImage(dims)) {
          omittedDegenerateImages++;
          messageChanged = true;
          changed = true;
          nextContent.push(degenerateImagePlaceholder(dims));
          continue;
        }
      }
      nextContent.push(block);
    }

    if (nextContent.length === 0 && messageChanged) {
      // Drop messages left completely empty by orphan tool_result removal.
      continue;
    }
    workingMessages.push(messageChanged ? { ...message, content: nextContent } : message);
  }

  const maxImages = options.maxImagesPerRequest;
  if (!skipImageRewrite && maxImages !== undefined && maxImages >= 0) {
    const imagePositions: Array<{ messageIndex: number; blockIndex: number }> = [];
    workingMessages.forEach((message, messageIndex) => {
      message.content.forEach((block, blockIndex) => {
        if (block.type === "image") {
          imagePositions.push({ messageIndex, blockIndex });
        }
      });
    });

    const excessCount = imagePositions.length - maxImages;
    if (excessCount > 0) {
      changed = true;
      omittedExcessImages = excessCount;
      const toOmit = imagePositions.slice(0, excessCount);
      const omitByMessage = new Map<number, Set<number>>();
      for (const pos of toOmit) {
        let set = omitByMessage.get(pos.messageIndex);
        if (!set) {
          set = new Set();
          omitByMessage.set(pos.messageIndex, set);
        }
        set.add(pos.blockIndex);
      }
      for (const [messageIndex, blockIndices] of omitByMessage) {
        const original = workingMessages[messageIndex]!;
        const nextContent = original.content.map((block, blockIndex) =>
          blockIndices.has(blockIndex) ? excessImagePlaceholder(maxImages) : block,
        );
        workingMessages[messageIndex] = { ...original, content: nextContent };
      }
    }
  }

  return {
    request: changed ? { ...request, messages: workingMessages } : request,
    removedOrphanToolResults,
    omittedDegenerateImages,
    omittedExcessImages,
  };
}
