import type { StyledLine } from "../engine/index.js";
import type {
  MarkdownRenderOptions,
  MarkdownRendererRegistration,
  MarkdownService,
} from "../extensions/types.js";
import type { DocumentBlock } from "../rendering/document.js";
import { wrapSpans } from "../rendering/width.js";

/**
 * Lightweight plain-text fallback used when no markdown renderer extension is
 * registered or enabled, keeping the runtime independent of concrete parsers.
 */
export function createPlainTextMarkdownService(): MarkdownService {
  const blocks = (source: string, options: MarkdownRenderOptions): DocumentBlock[] => {
    const id = `${options.blockId ?? "markdown"}:0`;
    const key = `${id}:${options.themeId ?? ""}:${source}`;
    return [
      {
        id,
        key,
        render: (width) => wrapSpans([{ text: source }], Math.max(1, width)),
      },
    ];
  };
  return {
    id: "builtin.plaintext-fallback",
    blocks,
    render: (source, options) =>
      blocks(source, options).flatMap((block) => [...block.render(options.width)]),
  };
}

export function adaptMarkdownRegistration(
  reg: MarkdownRendererRegistration,
  onInvalidate: () => void,
  resolveCodeFence?: (lang: string, code: string, width: number) => StyledLine[] | null,
): MarkdownService {
  const base: MarkdownService = reg.create
    ? reg.create(onInvalidate)
    : {
        id: reg.id,
        blocks: (source, options) => {
          if (reg.blocks) return reg.blocks(source, options);
          if (reg.render) {
            const id = `${options.blockId ?? "markdown"}:0`;
            const key = `${id}:${options.themeId ?? ""}:${source}`;
            return [
              {
                id,
                key,
                render: (width) => reg.render!(source, { ...options, width }),
              },
            ];
          }
          return createPlainTextMarkdownService().blocks(source, options);
        },
        render: (source, options) => {
          if (reg.render) return reg.render(source, options);
          return base.blocks(source, options).flatMap((block) => [...block.render(options.width)]);
        },
        themeTokens: reg.themeTokens,
      };

  const withOptions = (options: MarkdownRenderOptions): MarkdownRenderOptions =>
    options.renderCodeFence || !resolveCodeFence
      ? options
      : { ...options, renderCodeFence: resolveCodeFence };

  return {
    id: base.id ?? reg.id,
    blocks: (source, options) => base.blocks(source, withOptions(options)),
    render: (source, options) => base.render(source, withOptions(options)),
    retainStreams: base.retainStreams?.bind(base),
    clearStreams: base.clearStreams?.bind(base),
    releaseStream: base.releaseStream?.bind(base),
    themeTokens: base.themeTokens?.bind(base) ?? reg.themeTokens,
    dispose: base.dispose?.bind(base),
  };
}
