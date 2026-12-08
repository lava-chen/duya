import { describe, expect, it } from "vitest";
import { resolveNotebookLink } from "./vault-links.js";

describe("Notebook Markdown links", () => {
  it("resolves a relative note or heading inside the current folder vault", () => {
    expect(resolveNotebookLink("../组会%20记录.md#本周%20进展", "notes/week.md")).toEqual({
      type: "note", path: "组会 记录.md", heading: "本周-进展",
    });
    expect(resolveNotebookLink("#研究结果", "notes/week.md")).toEqual({
      type: "note", path: "notes/week.md", heading: "研究结果",
    });
    expect(resolveNotebookLink("https://example.org/page", "notes/week.md"))
      .toEqual({ type: "external", url: "https://example.org/page" });
  });

  it.each(["../../outside.md", "%2e%2e/%2e%2e/outside.md", "/tmp/data.md", "%2fetc/test.md",
    "file:///tmp/data.md", "javascript:foo()", "https://user:pass@example.org", "//example.org/a",
    "C:/notes/secret.md", "study.csv", "x/%00x.md", "../.git/config.md", "%255c..%255csecret"])
  ("treats unsupported or out-of-vault targets as text: %s", target => {
    expect(resolveNotebookLink(target, "notes/current.md")).toBeUndefined();
  });
});
