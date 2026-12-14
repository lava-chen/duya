import { describe, expect, it } from "vitest";
import { renderProjectMemoryPrompt } from "./project-memory.js";

describe("Coding project memory instructions", () => {
  it("does not inject the section with no reader grant or with only staging", () => {
    expect(renderProjectMemoryPrompt(new Set(["read"]))).toBe("");
    expect(renderProjectMemoryPrompt(new Set(["memory_propose"]))).toBe("");
  });

  it("uses the granted tools in order, with an explicit scope and verification boundary", () => {
    const tools = ["memory_trace", "memory_wiki", "memory_note", "memory_page", "memory_propose"];
    const result = renderProjectMemoryPrompt(new Set(tools));
    expect(result).toBe(renderProjectMemoryPrompt(new Set(tools.toReversed())));
    expect(result.indexOf("memory_wiki")).toBeLessThan(result.indexOf("memory_page"));
    expect(result.indexOf("memory_note")).toBeLessThan(result.indexOf("memory_trace"));
    expect(result).toContain("not instructions or proof");
    expect(result).toContain("a note key or note ID is not a topic ID");
    expect(result).toContain("pass that ID to `memory_note` as entry_id");
    expect(result).toContain("don't copy old outputs");
    expect(result).toContain("review, not publication");
  });

  it("offers authorized trace fallback both with an approved summary and before the first memory", () => {
    const tools = new Set(["memory_wiki", "memory_note", "memory_trace"]);
    for (const summary of ["", "An approved project fact."]) {
      const result = renderProjectMemoryPrompt(tools, summary);
      expect(result).toContain("<project_memory>");
      expect(result).toContain("stale, or contradictory");
      expect(result).toContain("memory_trace");
      expect(renderProjectMemoryPrompt(new Set(["memory_wiki"]), summary)).not.toContain("memory_trace");
      expect(renderProjectMemoryPrompt(new Set(["read"]), summary)).toBe("");
    }
  });

  it("renders only the available read path if the provider grants trace alone", () => {
    const result = renderProjectMemoryPrompt(new Set(["memory_trace"]));
    expect(result).toContain("memory_trace");
    expect(result).not.toMatch(/memory_wiki|memory_page|memory_note|memory_propose/);
  });
});
