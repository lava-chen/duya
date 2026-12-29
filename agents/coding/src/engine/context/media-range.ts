import type { ContentBlock } from "@duya/ai/schema";
import { isMediaBlock } from "./rejected-media-retry.js";

const KNOWN_MEDIA_WRAPPER_TAGS = new Set([
  "image",
  "audio",
  "video",
  "attachment",
  "file",
  "media",
]);

const OPENING_TAG_RE = /^<([a-z][a-z0-9_-]*)(?:\s[^<>]*)?>$/i;
const CLOSING_TAG_RE = /^<\/([a-z][a-z0-9_-]*)\s*>$/i;

function parseOpeningTag(block: ContentBlock | undefined): string | null {
  if (!block || block.type !== "text") return null;
  const match = OPENING_TAG_RE.exec(block.text.trim());
  return match ? match[1]!.toLowerCase() : null;
}

function parseClosingTag(block: ContentBlock | undefined): string | null {
  if (!block || block.type !== "text") return null;
  const match = CLOSING_TAG_RE.exec(block.text.trim());
  return match ? match[1]!.toLowerCase() : null;
}

function hasMatchingClosingTag(
  content: ReadonlyArray<ContentBlock>,
  fromIndex: number,
  tag: string,
): boolean {
  for (let i = fromIndex; i < content.length; i++) {
    if (parseClosingTag(content[i]) === tag) return true;
  }
  return false;
}

function hasMatchingOpeningTag(
  content: ReadonlyArray<ContentBlock>,
  beforeIndex: number,
  tag: string,
): boolean {
  for (let i = beforeIndex - 1; i >= 0; i--) {
    if (parseOpeningTag(content[i]) === tag) return true;
  }
  return false;
}

/**
 * Finds the half-open `[start, end)` range encompassing the media block at
 * `mediaIndex` together with its adjacent opening/closing harness labels
 * (for example `<image>` / `</image>`, `<audio>` / `</audio>`,
 * `<attachment ...>` / `</attachment>`).
 */
export function findMediaRange(
  content: ReadonlyArray<ContentBlock>,
  mediaIndex: number,
): { start: number; end: number } {
  if (mediaIndex < 0 || mediaIndex >= content.length) {
    return { start: mediaIndex, end: mediaIndex };
  }

  let start = mediaIndex;
  let end = mediaIndex + 1;

  // Expand paired opening/closing wrapper labels outward so nested wrappers stay atomic.
  while (start > 0 && end < content.length) {
    const openTag = parseOpeningTag(content[start - 1]);
    const closeTag = parseClosingTag(content[end]);
    if (openTag && closeTag && openTag === closeTag) {
      start--;
      end++;
      continue;
    }
    break;
  }

  // Absorb an unpaired adjacent known media label only when no partner exists on the other side.
  while (start > 0) {
    const openTag = parseOpeningTag(content[start - 1]);
    if (
      openTag &&
      KNOWN_MEDIA_WRAPPER_TAGS.has(openTag) &&
      !hasMatchingClosingTag(content, end, openTag)
    ) {
      start--;
      continue;
    }
    break;
  }

  while (end < content.length) {
    const closeTag = parseClosingTag(content[end]);
    if (
      closeTag &&
      KNOWN_MEDIA_WRAPPER_TAGS.has(closeTag) &&
      !hasMatchingOpeningTag(content, start, closeTag)
    ) {
      end++;
      continue;
    }
    break;
  }

  return { start, end };
}

/**
 * Removes a trailing media block together with its adjacent opening/closing
 * harness labels as one atomic unit, leaving non-media trailing content untouched.
 */
export function dropTrailingMediaUnit(content: ReadonlyArray<ContentBlock>): ContentBlock[] {
  if (content.length === 0) return [];

  let i = content.length - 1;
  while (i >= 0) {
    const closeTag = parseClosingTag(content[i]);
    if (closeTag && KNOWN_MEDIA_WRAPPER_TAGS.has(closeTag)) {
      i--;
      continue;
    }
    break;
  }

  if (i >= 0 && isMediaBlock(content[i]!)) {
    const range = findMediaRange(content, i);
    if (range.end === content.length) {
      return content.slice(0, range.start);
    }
  }

  return content.slice();
}
