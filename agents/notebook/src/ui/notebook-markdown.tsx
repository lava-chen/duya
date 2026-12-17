import React, { useEffect, useMemo, useState } from "react";
import { common, createLowlight } from "lowlight";
import { Check, Copy } from "lucide-react";
import { CodeBlock, MarkdownView } from "@duya/ui/agent";
import { markdownFrontMatterLength } from "../engine/doc-state-mirror.js";
import styles from "./notebook.module.css";

const highlight = createLowlight(common);
const aliases: Record<string, string> = { sh: "bash", shell: "bash", js: "javascript", ts: "typescript", py: "python", rs: "rust", yml: "yaml" };

function NotebookCode({ lang, code, zh }: { lang: string; code: string; zh: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const content = useMemo(() => {
    const language = aliases[lang] ?? lang;
    if (code.length > 30_000 || !highlight.registered(language)) return code;
    type Node = ReturnType<typeof highlight.highlight>["children"][number];
    const render = (node: Node, index: number): React.ReactNode => node.type === "text" ? node.value
      : <span key={index} className={Array.isArray(node.properties.className) ? node.properties.className.join(" ") : undefined}>
        {node.children.map(render)}
      </span>;
    try { return highlight.highlight(language, code).children.map(render); } catch { return code; }
  }, [lang, code]);
  return <div className={styles.codeCard}>
    <header><span>{lang || (zh ? "纯文本" : "Text")}</span>
      <button type="button" aria-label={copied ? (zh ? "已复制" : "Copied") : (zh ? "复制代码" : "Copy code")}
        onClick={() => void navigator.clipboard?.writeText(code).then(() => setCopied(true)).catch(() => {})}>
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </header>
    <CodeBlock>{content}</CodeBlock>
  </div>;
}

let renderQueue = Promise.resolve();
const MAX_DIAGRAM_LENGTH = 24_000;

function MermaidDiagram({ code, theme, zh }: { code: string; theme: "light" | "dark"; zh: boolean }) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setUrl(undefined);
    setFailed(false);
    // Markdown is untrusted. Disable interaction and use the result as an
    // inert image rather than inserting generated SVG into the document.
    const task = renderQueue.then(async () => {
      if (!current) return;
      const source = code.trim().replace(/^---\r?\n[\s\S]*?\r?\n---\s*/u, "").replace(/%%\{[\s\S]*?\}%%/gu, "");
      if (source.length > MAX_DIAGRAM_LENGTH) throw new Error("Diagram too large");
      const { default: mermaid } = await import("mermaid");
      if (!current) return;
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", htmlLabels: false,
        maxTextSize: MAX_DIAGRAM_LENGTH, maxEdges: 250, suppressErrorRendering: true,
        theme: theme === "dark" ? "dark" : "default" });
      const result = await mermaid.render("duya-notebook-diagram-" + crypto.randomUUID(), source);
      if (current) setUrl("data:image/svg+xml;charset=utf-8," + encodeURIComponent(result.svg));
    });
    renderQueue = task.catch(() => {});
    void task.catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [code, theme]);

  return failed ? <div>
    <p role="status">{zh ? "无法渲染此图，显示源代码。" : "Could not render diagram. Showing its source."}</p>
    <NotebookCode lang="mermaid" code={code} zh={zh} />
  </div> : <figure className={styles.diagram}>
    {url ? <img src={url} alt={zh ? "Mermaid 图表" : "Mermaid diagram"} />
      : <span role="status">{zh ? "正在渲染图表…" : "Rendering diagram…"}</span>}
  </figure>;
}

export function NotebookMarkdown({ source, theme, zh, resolveLink }: {
  source: string; theme: "light" | "dark"; zh: boolean; resolveLink?: (href: string) => (() => void) | null;
}) {
  const plain = source.slice(markdownFrontMatterLength(source));
  return <MarkdownView source={plain} resolveFileLink={resolveLink} renderCodeFence={(lang, code) =>
    lang === "mermaid" ? <MermaidDiagram code={code} theme={theme} zh={zh} />
      : <NotebookCode lang={lang} code={code} zh={zh} />} />;
}
