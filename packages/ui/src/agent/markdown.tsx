import { CodeBlock, FileBadge } from "./blocks";
import React from "react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

export interface MarkdownViewProps {
  source: string;
  renderCodeFence?: (lang: string, code: string) => React.ReactNode;
}

const FILE_PATH = /^(?:\.{0,2}[\\/])?(?:[\w@.~-]+[\\/])*[\w@.~-]+(?:\.[A-Za-z][\w]{0,9})?$/;

/** Inline code that reads as a path (a separator or a file extension) becomes a file badge. */
function isFilePath(text: string) {
  if (!text || text.length > 160 || /\s/.test(text)) return false;
  if (!FILE_PATH.test(text)) return false;
  return /[\\/]/.test(text) || /\.[A-Za-z][\w]{0,9}$/.test(text);
}

export function MarkdownView({
  source,
  renderCodeFence,
}: MarkdownViewProps) {
  return (
    <div
      data-duya-markdown="builtin.react-markdown"
      className="duya-markdown prose prose-sm max-w-none break-words text-[var(--text)] dark:prose-invert"
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={{
          pre({ children }) {
            return <>{children}</>;
          },
          code({ className, children, ...rest }) {
            const match = /language-([^\s]+)/.exec(className || "");
            const rawCode = String(children).replace(/\n$/, "");
            const isBlock = Boolean(match) || rawCode.includes("\n");
            if (isBlock) {
              const lang = (match?.[1] ?? "").toLowerCase();
              const custom = renderCodeFence?.(lang, rawCode);
              if (custom !== null && custom !== undefined) {
                return <>{custom}</>;
              }
              return (
                <div className="my-2 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface)]">
                  {lang ? (
                    <div className="border-b border-[var(--border-weak)] px-3 py-1 font-mono text-[11px] text-[var(--muted)]">
                      {lang}
                    </div>
                  ) : null}
                  <CodeBlock className="text-xs leading-relaxed">{rawCode}</CodeBlock>
                </div>
              );
            }
            if (isFilePath(rawCode)) {
              return <FileBadge path={rawCode} />;
            }
            return (
              <code
                {...rest}
                className="rounded bg-[var(--surface)] px-1 py-0.5 font-mono text-[0.88em] text-[var(--text)]"
              >
                {children}
              </code>
            );
          },
          a({ href, children }) {
            return (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--accent)] underline underline-offset-2"
              >
                {children}
              </a>
            );
          },
        }}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}

