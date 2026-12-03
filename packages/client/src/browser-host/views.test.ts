import { expect, it } from "vitest";
import { createHostViews, sandboxedViewProps } from "./views.js";

it("looks up only explicitly registered views, without eagerly loading them", async () => {
  let loaded = 0;
  const views = createHostViews({ coding: async () => { loaded += 1; return "coding"; } });
  expect(views.has("coding")).toBe(true);
  expect(views.get("constructor")).toBeUndefined();
  expect(loaded).toBe(0);
  expect(await views.get("coding")?.()).toBe("coding");
  expect(loaded).toBe(1);
});

it("produces an opaque iframe document without a network or same-origin grant", () => {
  const view = sandboxedViewProps("Notes", "<h1>Notes</h1>");
  expect(view.sandbox).toBe("allow-scripts");
  expect(view.srcDoc).toContain("default-src 'none'");
  expect(view.srcDoc).toContain("<h1>Notes</h1>");
});
