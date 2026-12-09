import { CodeBlock } from "./blocks";
import React from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

export interface MarkdownViewProps {
  source: string;
  /** Render an attachment without activating links or fetching embedded images. */
  inert?: boolean;
  resolveFileLink?: (href: string) => (() => void) | null | undefined;
  renderCodeFence?: (lang: string, code: string) => React.ReactNode;
}

export function MarkdownView({
  source,
  inert,
  renderCodeFence,
  resolveFileLink,
}: MarkdownViewProps) {
  return (
    <div
      data-duya-markdown="builtin.react-markdown"
      className="duya-markdown max-w-none break-words text-[var(--duya-text-primary)]"
    >
      <ReactMarkdown
        urlTransform={(url, key) => key === "href" && resolveFileLink?.(url) !== undefined
          ? url : defaultUrlTransform(url)}
        remarkPlugins={[remarkGfm, remarkMath, remarkCjkFriendly]}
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
                <div className="my-2 overflow-hidden rounded-lg border border-[var(--duya-border-subtle)] bg-[var(--duya-bg-surface)]">
                  {lang ? (
                    <div className="border-b border-[var(--duya-border-subtle)] px-3 py-1 font-mono text-[11px] text-[var(--duya-text-secondary)]">
                      {lang}
                    </div>
                  ) : null}
                  <CodeBlock className="text-xs leading-relaxed">{rawCode}</CodeBlock>
                </div>
              );
            }
            return (
              <code
                {...rest}
                className="duya-markdown-inline-code"
              >
                {children}
              </code>
            );
          },
          ...(inert && { img: ({ alt }: { alt?: string }) => <span>{alt || "[Image]"}</span> }),
          a({ href, children }) {
            if (inert) return <span>{children}</span>;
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
        }}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}

