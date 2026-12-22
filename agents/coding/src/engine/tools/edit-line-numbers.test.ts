import { describe, expect, it } from "vitest";
import {
  normalizeEditsForLineNumberRetry,
  stripLineNumberPrefixesFromBlock,
} from "./edit-line-numbers.js";

describe("stripLineNumberPrefixesFromBlock", () => {
  it.each([
    ["arrow", "12→const a = 1;\n  13→  const b = 2;", "const a = 1;\n  const b = 2;"],
    ["tab", "12\tconst a = 1;\n  13\t  const b = 2;", "const a = 1;\n  const b = 2;"],
    ["colon", "12: const a = 1;\n  13:   const b = 2;", "const a = 1;\n  const b = 2;"],
    ["pipe with space", "12| const a = 1;\n13 | const b = 2;", "const a = 1;\nconst b = 2;"],
    ["pipe without space", "12|const a = 1;\n13 |const b = 2;", "const a = 1;\nconst b = 2;"],
  ])("strips consistent %s line-number prefixes while preserving indentation", (_label, input, expected) => {
    expect(stripLineNumberPrefixesFromBlock(input)).toBe(expected);
  });

  it("leaves blank lines and trailing newlines intact", () => {
    expect(stripLineNumberPrefixesFromBlock("1→first\n\n3→third\n")).toBe("first\n\nthird\n");
    expect(stripLineNumberPrefixesFromBlock("1: first\n   \n3: third")).toBe("first\n   \nthird");
  });

  it("returns null for empty or whitespace-only blocks", () => {
    expect(stripLineNumberPrefixesFromBlock("")).toBeNull();
    expect(stripLineNumberPrefixesFromBlock("   \n\t\n")).toBeNull();
  });

  it("returns null when unprefixed lines are mixed in", () => {
    expect(stripLineNumberPrefixesFromBlock("12→const a = 1;\nconst b = 2;")).toBeNull();
    expect(stripLineNumberPrefixesFromBlock("const a = 1;\n13: const b = 2;")).toBeNull();
  });

  it("returns null when prefix styles are mixed across lines", () => {
    expect(stripLineNumberPrefixesFromBlock("12→const a = 1;\n13: const b = 2;")).toBeNull();
    expect(stripLineNumberPrefixesFromBlock("12\tconst a = 1;\n13| const b = 2;")).toBeNull();
  });

  it("does not match colon prefixes without a following space", () => {
    expect(stripLineNumberPrefixesFromBlock("12:const a = 1;")).toBeNull();
  });
});

describe("normalizeEditsForLineNumberRetry", () => {
  it("returns null when no edit has strippable oldText prefixes", () => {
    expect(normalizeEditsForLineNumberRetry([{ oldText: "alpha", newText: "beta" }])).toBeNull();
    expect(normalizeEditsForLineNumberRetry([{ oldText: "alpha", newText: "1: item" }])).toBeNull();
    expect(normalizeEditsForLineNumberRetry([{ oldText: "12→", newText: "beta" }])).toBeNull();
  });

  it("strips prefixes from both oldText and prefix-shaped newText", () => {
    expect(
      normalizeEditsForLineNumberRetry([
        { oldText: "12→const a = 1;\n13→return a;", newText: "12→const a = 2;\n13→return a;" },
      ]),
    ).toEqual([{ oldText: "const a = 1;\nreturn a;", newText: "const a = 2;\nreturn a;" }]);
  });

  it("keeps plain or empty newText intact when stripping oldText", () => {
    expect(
      normalizeEditsForLineNumberRetry([
        { oldText: "12: old line", newText: "new line" },
        { oldText: "13| delete me", newText: "" },
      ]),
    ).toEqual([
      { oldText: "old line", newText: "new line" },
      { oldText: "delete me", newText: "" },
    ]);
  });

  it("leaves unprefixed edits in a batch untouched even if newText looks numbered", () => {
    expect(
      normalizeEditsForLineNumberRetry([
        { oldText: "heading", newText: "1: first item" },
        { oldText: "12→target", newText: "12→updated" },
      ]),
    ).toEqual([
      { oldText: "heading", newText: "1: first item" },
      { oldText: "target", newText: "updated" },
    ]);
  });
});
