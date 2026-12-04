import React from "react";
import { MarkdownView } from "@duya/ui/agent";
import type { UiExtension } from "../../extensions/types";

export const BUILTIN_UI_MARKDOWN_ID = "builtin.react-markdown";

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
        render: (props) => <MarkdownView {...props} />,
      });
    },
  };
}
