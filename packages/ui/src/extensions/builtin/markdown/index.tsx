import React from "react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import type { UiExtension, UiMarkdownRenderProps } from "../../types";

export const BUILTIN_UI_MARKDOWN_ID = "builtin.react-markdown";

function BuiltinMarkdownView({
  source,
  renderCodeFence,
}: UiMarkdownRenderProps) {
  return (
    <div
      data-duya-markdown={BUILTIN_UI_MARKDOWN_ID}
      className="prose prose-sm max-w-none break-words text-[var(--text)] dark:prose-invert"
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
                  <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-[var(--text)]">
                    <code>{rawCode}</code>
                  </pre>
                </div>
              );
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

/**
 * Built-in UI Markdown extension backed by `react-markdown`, `remark-gfm`,
 * `remark-math`, and `rehype-katex`, with pluggable `renderCodeFence` support.
 */
export function createMarkdownUiExtension(): UiExtension {
  return {
    name: "builtin.ui.markdown",
    order: 5,
    register(api) {
      api.registerMarkdownRenderer?.({
        id: BUILTIN_UI_MARKDOWN_ID,
        priority: 0,
        render: (props) => <BuiltinMarkdownView {...props} />,
      });
    },
  };
}
