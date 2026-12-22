import { describe, expect, it } from "vitest";
import type { ContentBlock } from "@duya/ai/schema";
import { dropTrailingMediaUnit, findMediaRange } from "./media-range.js";

const img: ContentBlock = { type: "image", url: "data:image/png;base64,AAAA", mimeType: "image/png" };
const audio: ContentBlock = { type: "blob_ref", uri: "file:///tmp/a.mp3", mimeType: "audio/mpeg" };
const text = (value: string): ContentBlock => ({ type: "text", text: value });

describe("media-range", () => {
  it("detects paired and nested adjacent harness labels around media blocks", () => {
    const content: ContentBlock[] = [
      text("intro"),
      text('<attachment name="shot.png">'),
      text("<image>"),
      img,
      text("</image>"),
      text("</attachment>"),
      text("outro"),
    ];
    expect(findMediaRange(content, 3)).toEqual({ start: 1, end: 6 });
  });

  it("handles bare media blocks and avoids stealing balanced container closing tags", () => {
    const bare: ContentBlock[] = [text("before"), img, text("after")];
    expect(findMediaRange(bare, 1)).toEqual({ start: 1, end: 2 });

    const balanced: ContentBlock[] = [text("<attachment>"), text("caption"), img, text("</attachment>")];
    expect(findMediaRange(balanced, 2)).toEqual({ start: 2, end: 3 });

    expect(findMediaRange(bare, -1)).toEqual({ start: -1, end: -1 });
    expect(findMediaRange(bare, 10)).toEqual({ start: 10, end: 10 });
  });

  it("drops a trailing media unit atomically and leaves non-media trailing content untouched", () => {
    const withAudio: ContentBlock[] = [
      text("listen"),
      text("<audio>"),
      audio,
      text("</audio>"),
    ];
    expect(dropTrailingMediaUnit(withAudio)).toEqual([text("listen")]);

    const withAttachment: ContentBlock[] = [
      text("see"),
      text('<attachment id="1">'),
      text("<image>"),
      img,
      text("</image>"),
      text("</attachment>"),
    ];
    expect(dropTrailingMediaUnit(withAttachment)).toEqual([text("see")]);

    const twoUnits: ContentBlock[] = [
      text("<image>"),
      img,
      text("</image>"),
      text("<image>"),
      img,
      text("</image>"),
    ];
    expect(dropTrailingMediaUnit(twoUnits)).toEqual([text("<image>"), img, text("</image>")]);

    const trailingText: ContentBlock[] = [
      text("<image>"),
      img,
      text("</image>"),
      text("follow up"),
    ];
    expect(dropTrailingMediaUnit(trailingText)).toEqual(trailingText);
    expect(dropTrailingMediaUnit([])).toEqual([]);
  });
});
