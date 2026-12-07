import { expect, it } from "vitest";
import { titleFromUserContent } from "./title-from-content.js";

it("uses the first nonempty text line, not attachments or formatting", () => {
  expect(titleFromUserContent([null, { type: "image", text: "attachment" }, { type: "text", text: " \n " },
    { type: "text", text: "  修会话\nDetails" }])).toBe("修会话");
  expect(titleFromUserContent([{ type: "text", text: "a\u001bb" }])).toBe("a b");
  expect(titleFromUserContent([{ type: "image" }])).toBeUndefined();
});

it("truncates on Unicode character boundaries", () => {
  expect(titleFromUserContent([{ type: "text", text: "🙂".repeat(97) }])).toBe("🙂".repeat(95) + "…");
});
