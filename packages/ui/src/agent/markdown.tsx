import { CodeBlock } from "./blocks";
import { Check, Copy, WrapText } from "lucide-react";
import { common, createLowlight } from "lowlight";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

export interface MarkdownViewProps {
  source: string;
  /** Split completed prefix blocks when actively streaming for O(tail) updates. */
  streaming?: boolean;
  /** Render an attachment without activating links or fetching embedded images. */
  inert?: boolean;
  resolveFileLink?: (href: string) => (() => void) | null | undefined;
  renderArtifact?: (href: string, label: string, image: boolean, standalone?: boolean) => React.ReactNode;
  renderCodeFence?: (lang: string, code: string) => React.ReactNode;
}

const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkCjkFriendly];
const REHYPE_PLUGINS = [rehypeKatex];
const MAX_STREAMING_BLOCKS = 256;

const highlighter = createLowlight(common);
const languageAliases = new Map([["shell", "bash"], ["sh", "bash"], ["zsh", "bash"], ["tsx", "typescript"], ["jsx", "javascript"]]);
type HighlightNode = ReturnType<typeof highlighter.highlight>["children"][number];
function renderToken(token: HighlightNode, index: number): React.ReactNode {
  if (token.type === "text") return token.value;
  if (token.type !== "element") return null;
  return <span key={index} className={Array.isArray(token.properties.className) ? token.properties.className.join(" ") : undefined}>
    {token.children.map(renderToken)}
  </span>;
}

/**
 * Split streaming markdown into paragraph-level blocks on `\n\n` boundaries
 * while keeping open fenced code blocks and `$$` display math blocks intact.
 */
export function splitStreamingMarkdownBlocks(source: string): string[] {
  if (!source) return [""];
  const lines = source.split("\n");
  const blocks: string[] = [];
  let start = 0;
  let fence: { char: "`" | "~"; length: number } | null = null;
  let inMath = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (fence) {
      const closeMatch = new RegExp(`^\\s{0,3}${fence.char}{${fence.length},}\\s*$`).exec(line);
      if (closeMatch) fence = null;
      continue;
    }

    if (inMath) {
      if (trimmed.endsWith("$$")) inMath = false;
      continue;
    }

    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      // CommonMark forbids backticks in backtick-fence info strings.
      if (marker[0] === "~" || !rest.includes("`")) {
        fence = { char: marker[0] as "`" | "~", length: marker.length };
        continue;
      }
    }

    if (trimmed.startsWith("$$")) {
      if (trimmed.length === 2 || !trimmed.endsWith("$$")) {
        inMath = true;
      }
      continue;
    }

    if (trimmed === "" && i > start) {
      const block = lines.slice(start, i).join("\n");
      if (block.trim().length > 0) blocks.push(block);
      while (i + 1 < lines.length && lines[i + 1]!.trim() === "") i++;
      start = i + 1;
    }
  }

  const tail = lines.slice(start).join("\n");
  if (tail.trim().length > 0 || blocks.length === 0) {
    blocks.push(tail);
  }

  if (blocks.length > MAX_STREAMING_BLOCKS) {
    const overflow = blocks.length - MAX_STREAMING_BLOCKS + 1;
    return [blocks.slice(0, overflow).join("\n\n"), ...blocks.slice(overflow)];
  }
  return blocks;
}

function MarkdownCodeBlock({ code, lang }: { code: string; lang: string }) {
  const [wrap, setWrap] = useState(true);
  const [copiedCode, setCopiedCode] = useState<string>();
  const copied = copiedCode === code;
  const copyLabel = copied ? "Copied" : "Copy code";
  const content = useMemo(() => {
    const language = languageAliases.get(lang) ?? lang;
    if (!language || code.length > 30_000 || !highlighter.registered(language)) return code;
    try { return highlighter.highlight(language, code).children.map(renderToken); }
    catch { return code; }
  }, [code, lang]);
  return (
    <div className="duya-markdown-code-block" data-wrap={wrap}>
      <CodeBlock>{content}</CodeBlock>
      <div className="duya-markdown-code-actions">
        <button type="button" aria-label="Word wrap" title="Word wrap" aria-pressed={wrap}
          onClick={() => setWrap((enabled) => !enabled)}>
          <WrapText size={14} aria-hidden="true" />
        </button>
        <button type="button" aria-label={copyLabel} title={copyLabel} onClick={async () => {
          try {
            await navigator.clipboard.writeText(code);
            setCopiedCode(code);
          } catch {
            setCopiedCode(undefined);
          }
        }}>
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        </button>
      </div>
    </div>
  );
}

function MarkdownImage({ src, alt, ...props }: React.ImgHTMLAttributes<HTMLImageElement>) {
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const close = useCallback(() => setMenu(undefined), []);
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = () => close();
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menu, close]);

  async function copyImage() {
    if (!src) return;
    try {
      const response = await fetch(src);
      if (!response.ok) throw new Error("Image request failed");
      const blob = await response.blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
    } catch {
      // Keep the browser context menu available when clipboard access is denied.
    } finally { close(); }
  }

  function saveImage() {
    if (!src) return;
    const link = document.createElement("a");
    link.href = src;
    link.download = src.split("/").at(-1)?.split(/[?#]/)[0] || "image";
    link.rel = "noopener";
    link.click();
    close();
  }

  return <>
    <img {...props} alt={alt} src={src} onContextMenu={event => {
      event.preventDefault();
      setMenu({ x: Math.min(event.clientX, window.innerWidth - 170), y: Math.min(event.clientY, window.innerHeight - 100) });
    }} />
    {menu && <div className="duya-image-context-menu" role="menu" style={{ left: menu.x, top: menu.y }} onPointerDown={event => event.stopPropagation()}>
      <button type="button" role="menuitem" onClick={() => void copyImage()}>Copy image</button>
      <button type="button" role="menuitem" onClick={saveImage}>Save image</button>
    </div>}
  </>;
}

const MarkdownBlock = React.memo(function MarkdownBlock({
  source,
  inert,
  renderCodeFence,
  resolveFileLink,
  renderArtifact,
}: Omit<MarkdownViewProps, "streaming">) {
  const urlTransform = useCallback(
    (url: string, key: string) =>
      (!inert && renderArtifact && url.startsWith("artifact:")) ||
      (key === "href" && resolveFileLink?.(url) !== undefined) ? url : defaultUrlTransform(url),
    [inert, renderArtifact, resolveFileLink],
  );

  const components = useMemo<Components>(
    () => ({
      pre({ node, children }) {
        const code = node?.children[0];
        // Custom rehype output (e.g. display math) is not a Markdown code block.
        if (code?.type !== "element" || code.tagName !== "code") return <pre>{children}</pre>;
        const classNames = code.properties.className;
        const lang = /(?:^|\s)language-([^\s]+)/.exec(
          Array.isArray(classNames) ? classNames.join(" ") : String(classNames ?? ""),
        )?.[1]?.toLowerCase() ?? "";
        const rawCode = code.children.map((part) => part.type === "text" ? part.value : "").join("").replace(/\n$/, "");
        return renderCodeFence?.(lang, rawCode) ?? <MarkdownCodeBlock code={rawCode} lang={lang} />;
      },
      code({ children }) {
        return <code className="duya-markdown-inline-code">{children}</code>;
      },
      img({ alt, src, node: _node, ...props }) {
        if (inert) return <span>{alt || "[Image]"}</span>;
        if (typeof src === "string" && src.startsWith("artifact:")) return renderArtifact?.(src, alt ?? "", true) ?? <span>{alt || "[Image]"}</span>;
        return src ? <MarkdownImage {...props} alt={alt} src={src} /> : <span>{alt || "[Image]"}</span>;
      },
      p({ node, children }) {
        if (!inert && renderArtifact && node) {
          const parts = node.children.filter(child => child.type !== "text" || child.value.trim() !== "");
          const link = parts.length === 1 ? parts[0] : undefined;
          if (link?.type === "element" && link.tagName === "a" &&
              typeof link.properties.href === "string" && link.properties.href.startsWith("artifact:")) {
            const label = link.children.flatMap(child => child.type === "text" ? [child.value] : []).join("");
            return renderArtifact(link.properties.href, label, false, true) ?? <p>{children}</p>;
          }
        }
        return <p>{children}</p>;
      },
      a({ href, children }) {
        if (inert) return <span>{children}</span>;
        if (href?.startsWith("artifact:")) return renderArtifact?.(href, typeof children === "string" ? children : "", false) ?? <span>{children}</span>;
        const open = href ? resolveFileLink?.(href) : undefined;
        if (open) return <button type="button" className="duya-markdown-file-link" onClick={open}>{children}</button>;
        if (!href || open === null) return <span>{children}</span>;
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            {children}
          </a>
        );
      },
    }),
    [inert, renderArtifact, renderCodeFence, resolveFileLink],
  );

  return (
    <ReactMarkdown
      urlTransform={urlTransform}
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={components}
    >
      {source}
    </ReactMarkdown>
  );
});

export const MarkdownView = React.memo(function MarkdownView({
  source,
  streaming,
  inert,
  renderCodeFence,
  resolveFileLink,
  renderArtifact,
}: MarkdownViewProps) {
  // Keep stable callback wrappers for streaming prefix blocks so newly created
  // inline closures on each delta do not invalidate React.memo on completed blocks.
  const resolveFileLinkRef = useRef(resolveFileLink);
  resolveFileLinkRef.current = resolveFileLink;
  const renderCodeFenceRef = useRef(renderCodeFence);
  renderCodeFenceRef.current = renderCodeFence;

  const stableResolveFileLink = useCallback(
    (href: string) => resolveFileLinkRef.current?.(href),
    [],
  );
  const stableRenderCodeFence = useCallback(
    (lang: string, code: string) => renderCodeFenceRef.current?.(lang, code),
    [],
  );

  const blockResolveFileLink = resolveFileLink ? stableResolveFileLink : undefined;
  const blockRenderCodeFence = renderCodeFence ? stableRenderCodeFence : undefined;
  const blocks = useMemo(
    () => (streaming ? splitStreamingMarkdownBlocks(source) : null),
    [source, streaming],
  );

  return (
    <div
      data-duya-markdown="builtin.react-markdown"
      className="duya-markdown max-w-none break-words text-[var(--duya-text-primary)]"
    >
      {blocks ? (
        blocks.map((block, index) => (
          <MarkdownBlock
            key={index}
            source={block}
            inert={inert}
            resolveFileLink={blockResolveFileLink}
            renderArtifact={renderArtifact}
            renderCodeFence={blockRenderCodeFence}
          />
        ))
      ) : (
        <MarkdownBlock
          source={source}
          inert={inert}
          resolveFileLink={resolveFileLink}
          renderArtifact={renderArtifact}
          renderCodeFence={renderCodeFence}
        />
      )}
    </div>
  );
});

