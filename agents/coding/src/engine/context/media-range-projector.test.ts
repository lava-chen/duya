import { describe, expect, it } from "vitest";
import type { ContentBlock, ModelCompleteRequest } from "@duya/ai/schema";
import { trimTrailingMediaFromMessages } from "./projector.js";

const img: ContentBlock = { type: "image", url: "data:image/png;base64,AAAA", mimeType: "image/png" };
const audio: ContentBlock = { type: "blob_ref", uri: "file:///tmp/a.mp3", mimeType: "audio/mpeg" };
const text = (value: string): ContentBlock => ({ type: "text", text: value });

describe("trimTrailingMediaFromMessages", () => {
  it("returns an empty array for empty message lists", () => {
    expect(trimTrailingMediaFromMessages([])).toEqual([]);
  });

  it("drops a trailing media unit and paired wrappers without mutating inputs", () => {
    const lastContent: ContentBlock[] = [
      text("inspect this"),
      text('<attachment name="shot.png">'),
      text("<image>"),
      img,
      text("</image>"),
      text("</attachment>"),
    ];
    const messages: ModelCompleteRequest["messages"] = [
      { role: "user", content: [text("start")] },
      { role: "assistant", content: [text("ok")] },
      { role: "user", content: lastContent, cacheHint: "ephemeral" },
    ];
    const snapshot = structuredClone(messages);

    const trimmed = trimTrailingMediaFromMessages(messages);

    expect(trimmed).toEqual([
      { role: "user", content: [text("start")] },
      { role: "assistant", content: [text("ok")] },
      { role: "user", content: [text("inspect this")], cacheHint: "ephemeral" },
    ]);
    expect(trimmed).not.toBe(messages);
    expect(trimmed[2]).not.toBe(messages[2]);
    expect(messages).toEqual(snapshot);
  });

  it("omits the trailing message only when dropping its media unit leaves it empty", () => {
    const messages: ModelCompleteRequest["messages"] = [
      { role: "user", content: [text("hello")] },
      {
        role: "user",
        content: [text("<audio>"), audio, text("</audio>")],
      },
    ];

    expect(trimTrailingMediaFromMessages(messages)).toEqual([
      { role: "user", content: [text("hello")] },
    ]);
  });

  it("omits a bare trailing media-only message", () => {
    const messages: ModelCompleteRequest["messages"] = [
      { role: "user", content: [img] },
    ];

    expect(trimTrailingMediaFromMessages(messages)).toEqual([]);
  });

  it("leaves messages untouched when trailing message ends with non-media content", () => {
    const messages: ModelCompleteRequest["messages"] = [
      { role: "user", content: [text("<image>"), img, text("</image>")] },
      { role: "assistant", content: [text("noted")] },
      { role: "user", content: [text("<image>"), img, text("</image>"), text("follow up")] },
    ];
    const snapshot = structuredClone(messages);

    const trimmed = trimTrailingMediaFromMessages(messages);

    expect(trimmed).toEqual(snapshot);
    expect(trimmed).not.toBe(messages);
  });

  it("drops only the final trailing media unit when multiple units exist", () => {
    const messages: ModelCompleteRequest["messages"] = [
      {
        role: "user",
        content: [
          text("<image>"),
          img,
          text("</image>"),
          text("<image>"),
          img,
          text("</image>"),
        ],
      },
    ];

    expect(trimTrailingMediaFromMessages(messages)).toEqual([
      { role: "user", content: [text("<image>"), img, text("</image>")] },
    ]);
  });
});
