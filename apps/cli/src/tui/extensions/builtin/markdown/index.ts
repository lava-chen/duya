import { MarkdownRenderer } from "./renderer.js";
import { markdownTheme } from "./theme.js";
import type { TuiExtension } from "../../types.js";

export const BUILTIN_MARKDOWN_ID = "builtin.marked";

/**
 * Built-in markdown renderer extension backed by `IncrementalMarkdownLexer`
 * and `lowlight`. Wrapped as a service slot so users can swap in alternatives.
 */
export function createMarkdownTuiExtension(): TuiExtension {
  return {
    name: "builtin.markdown",
    order: 5,
    register(api) {
      api.registerMarkdownRenderer?.({
        id: BUILTIN_MARKDOWN_ID,
        priority: 0,
        themeTokens: markdownTheme,
        create(onInvalidate) {
          const renderer = new MarkdownRenderer(onInvalidate);
          return {
            id: BUILTIN_MARKDOWN_ID,
            blocks: (source, options) => renderer.blocks(source, options),
            render: (source, options) => renderer.render(source, options),
            retainStreams: (ids) => renderer.retainStreams(ids),
            clearStreams: () => renderer.clearStreams(),
            releaseStream: (id) => renderer.releaseStream(id),
            themeTokens: markdownTheme,
            dispose: () => renderer.clearStreams(),
          };
        },
      });
    },
  };
}
