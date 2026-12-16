import { expect, it } from "vitest";
import { highlightSource } from "./syntax";

it.each([
  ["plot.PY", "def f():\n    return 42"],
  ["src/app.tsx", "export const label = <span>label</span>;"],
  ["src/main.rs", "fn main() { let x = 42; }"],
  ["src/main.c", "int main() { return 0; }"],
  ["wayland.toml", '[ui]\nname = "dark"'],
  ["Makefile", "all:\n\techo test"],
  ["bin/render", "#!/usr/bin/env python3\nprint(42)"],
])("highlights %s without changing source text or line boundaries", (path, source) => {
  const highlighted = highlightSource(path, source)!;
  expect(highlighted.flat().some(token => token.className?.includes("hljs-"))).toBe(true);
  expect(highlighted.map(line => line.map(token => token.text).join("")).join("\n")).toBe(source);
});

it("keeps unknown file types plain", () => {
  expect(highlightSource("notes.txt", "This is plain text.")).toBeNull();
});
