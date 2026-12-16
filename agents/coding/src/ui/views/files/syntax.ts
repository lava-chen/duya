import { common, createLowlight } from "lowlight";
import type { SourceLine } from "./source-lines";

const highlighter = createLowlight(common);
const languages: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  sh: "bash", bash: "bash", zsh: "bash", py: "python", rs: "rust",
  json: "json", css: "css", scss: "scss", html: "xml", xml: "xml", svg: "xml",
  md: "markdown", yaml: "yaml", yml: "yaml", go: "go", java: "java",
  c: "c", h: "c", cpp: "cpp", cxx: "cpp", cc: "cpp", hpp: "cpp", hxx: "cpp",
  sql: "sql", rb: "ruby", cs: "csharp", lua: "lua", kt: "kotlin", kts: "kotlin",
  swift: "swift", r: "r", php: "php", pl: "perl", ini: "ini", cfg: "ini", toml: "ini",
  graphql: "graphql", gql: "graphql", diff: "diff", patch: "diff", less: "less", wat: "wasm",
  pyi: "python", htm: "xml", xhtml: "xml", mdown: "markdown",
};
const filenames: Record<string, string> = {
  makefile: "makefile", gnumakefile: "makefile", ".bashrc": "bash", ".zshrc": "bash",
  ".bash_profile": "bash", ".profile": "bash", gemfile: "ruby", rakefile: "ruby",
};

export function highlightSource(path: string, source: string): SourceLine[] | null {
  const filename = path.split("/").at(-1)?.toLowerCase() ?? "";
  const extension = filename.includes(".") ? filename.split(".").at(-1)! : "";
  const shebang = source.startsWith("#!") ? source.split("\n", 1)[0] : "";
  const language = filenames[filename] ?? languages[extension] ??
    (/\b(?:sh|bash|zsh)\b/u.test(shebang) ? "bash" :
      /\bpython(?:[23](?:\.\d+)?)?\b/u.test(shebang) ? "python" :
        /\bnode\b/u.test(shebang) ? "javascript" : "");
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
