import { createLowlight } from "lowlight";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import bash from "highlight.js/lib/languages/bash";
import json from "highlight.js/lib/languages/json";
import css from "highlight.js/lib/languages/css";
import type { StyledSpan } from "../../../engine/index.js";

const lowlight = createLowlight({ javascript, typescript, python, rust, bash, json, css });
const aliases: Record<string, string> = { js: "javascript", ts: "typescript", py: "python", rs: "rust", sh: "bash", shell: "bash" };
interface Node { type: string; value?: string; properties?: { className?: unknown }; children?: Node[] }
export function highlight(code: string, language: string): StyledSpan[] {
  const name = aliases[language] ?? language;
  if (!lowlight.registered(name)) return [{ text: code, style: { fg: "code" } }];
  const spans: StyledSpan[] = [];
  const walk = (node: Node, fg = "code") => {
    const classes = node.properties?.className;
    if (Array.isArray(classes)) {
      const names = classes.join(" ");
      fg = /comment/.test(names) ? "muted" : /string|regexp/.test(names) ? "syntaxString" : /number|literal/.test(names) ? "syntaxNumber" : /keyword|built_in|type/.test(names) ? "syntaxKeyword" : fg;
    }
    if (node.type === "text") spans.push({ text: node.value ?? "", style: { fg } });
    for (const child of node.children ?? []) walk(child, fg);
  };
  walk(lowlight.highlight(name, code));
  return spans;
}
