import { expect, it } from "vitest";
import { sandboxedViewProps } from "./views.js";

it("produces an opaque iframe document without a network or same-origin grant", () => {
  const view = sandboxedViewProps("Notes", "<h1>Notes</h1>");
  expect(view.sandbox).toBe("allow-scripts");
  expect(view.srcDoc).toContain("default-src 'none'");
  expect(view.srcDoc).toContain("<h1>Notes</h1>");
});
