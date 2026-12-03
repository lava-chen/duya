import React, { type ReactNode } from "react";
import type {
  UiMarkdownRenderProps,
  UiMarkdownRendererRegistration,
  UiMarkdownService,
} from "../extensions/types";

/**
 * Lightweight plain-text fallback used when no markdown renderer extension is
 * registered or enabled, keeping the UI runtime independent of concrete parsers.
 */
export function createPlainTextUiMarkdownService(): UiMarkdownService {
  return {
    id: "builtin.plaintext-fallback",
    render({ source }) {
      return (
        <pre
          data-duya-markdown="plaintext-fallback"
          className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-[var(--text)]"
        >
          {source}
        </pre>
      );
    },
  };
}

export function adaptUiMarkdownRegistration(
  reg: UiMarkdownRendererRegistration,
  resolveCodeFence?: (lang: string, code: string) => ReactNode | null,
): UiMarkdownService {
  return {
    id: reg.id,
    render(props: UiMarkdownRenderProps) {
      const mergedProps: UiMarkdownRenderProps =
        props.renderCodeFence || !resolveCodeFence
          ? props
          : { ...props, renderCodeFence: resolveCodeFence };
      return reg.render(mergedProps);
    },
  };
}
