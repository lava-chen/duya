import { common, createLowlight } from "lowlight";
import type { SourceLine } from "./source-lines";

const highlighter = createLowlight(common);
const languages: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  sh: "bash", bash: "bash", zsh: "bash", py: "python", rs: "rust",
  json: "json", css: "css", scss: "scss", html: "xml", xml: "xml", svg: "xml",
  md: "markdown", yaml: "yaml", yml: "yaml", go: "go", java: "java",
  cpp: "cpp", hpp: "cpp", sql: "sql", rb: "ruby",
};

export function highlightSource(path: string, source: string): SourceLine[] | null {
  const extension = path.split("/").at(-1)?.split(".").at(-1)?.toLowerCase() ?? "";
  const language = languages[extension] ?? (source.startsWith("#!") && /\b(?:sh|bash)\b/.test(source.split("\n", 1)[0]) ? "bash" : "");
  if (!language || !highlighter.registered(language)) return null;
  const lines: SourceLine[] = [[]];
  type AstNode = ReturnType<typeof highlighter.highlight>["children"][number];
  function walk(node: AstNode, className?: string) {
    if (node.type === "element") {
      const own = node.properties.className;
      const nextClass = Array.isArray(own) ? own.filter(value => typeof value === "string").join(" ") : "";
      for (const child of node.children) walk(child, [className, nextClass].filter(Boolean).join(" "));
    } else if (node.type === "text") {
      node.value.split("\n").forEach((text, index) => {
        if (index) lines.push([]);
        if (text) lines.at(-1)!.push({ text, className });
      });
    }
  }
  for (const node of highlighter.highlight(language, source).children) walk(node);
  return lines;
}
