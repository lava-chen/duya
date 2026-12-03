import type { Token, Tokens } from "marked";
import { type Style, type StyledLine, type StyledSpan } from "../../../engine/index.js";
import { MarkdownBlockCache } from "../../../rendering/cache.js";
import { displayWidth, prefixLines, wrapSpans } from "../../../rendering/width.js";
import { IncrementalMarkdownLexer, type ParseUpdate } from "./lexer.js";
import { resolveLink, type LinkContext } from "../../../links/target.js";
import { renderTable } from "./table.js";
export interface MarkdownOptions extends LinkContext {
  width: number;
  themeId?: string;
  streaming?: boolean;
  /** Disable checkpoint parsing for comparisons against the complete lexer. */
  incremental?: boolean;
  blockId?: string;
  now?: number;
  renderCodeFence?: (lang: string, code: string, width: number) => StyledLine[] | null;
}
export interface MarkdownBlock { id: string; key: string; render: (width: number) => readonly StyledLine[] }

function inline(tokens: readonly Token[], style: Style = {}, context: LinkContext = {}): StyledSpan[] {
  return tokens.flatMap((token): StyledSpan[] => {
    switch (token.type) {
      case "strong": return inline(token.tokens ?? [], { ...style, bold: true }, context);
      case "em": return inline(token.tokens ?? [], { ...style, italic: true }, context);
      case "del": return inline(token.tokens ?? [], { ...style, strikethrough: true }, context);
      case "codespan": return [{ text: token.text, style: { ...style, fg: "inlineCode" } }];
      case "br": return [{ text: "\n", style }];
      case "link": case "image": {
        const image = token.type === "image";
        const target = resolveLink(token.href, context);
        const label = image ? [{ text: `[Image: ${token.text || "image"}]`, style: { ...style, fg: "link", underline: true } }] : inline(token.tokens ?? [], { ...style, fg: "link", underline: true }, context);
        const clickable = label.map((span) => ({ ...span,
          href: context.hyperlinks && target ? target.href : undefined,
          hit: target ? { id: image ? "image" : "link", cursor: "pointer" as const, data: target } : undefined,
        }));
        const comparison = token.href.startsWith("mailto:") ? token.href.slice(7) : token.href;
        const fallback = (!context.hyperlinks || !target) && (image || token.text !== comparison && token.text !== token.href);
        return [...clickable, ...(fallback ? [{ text: ` (${token.href})`, style: { ...style, fg: "muted" }, hit: target ? { id: image ? "image" : "link", cursor: "pointer" as const, data: target } : undefined }] : [])];
      }
      default: return "tokens" in token && token.tokens ? inline(token.tokens, style, context) : [{ text: "text" in token && typeof token.text === "string" ? token.text : token.raw, style }];
    }
  });
}

export class MarkdownRenderer {
  readonly cache = new MarkdownBlockCache<readonly StyledLine[]>();
  private highlight?: typeof import("./highlight.js").highlight;
  private loading?: Promise<void>;
  private highlightVersion = 0;
  private codeCache = new MarkdownBlockCache<StyledSpan[]>(200, 1_000_000);
  private codeTimes = new MarkdownBlockCache<{ at: number; text: string; spans: StyledSpan[] }>(200);
  private streams = new MarkdownBlockCache<IncrementalMarkdownLexer>(16, 8_000_000);
  private tokenKeys = new WeakMap<Token, { context: string; key: string }>();
  readonly parseStats = { fullRuns: 0, incrementalRuns: 0, reusedRuns: 0, inputCharacters: 0, parsedCharacters: 0, reusedTokens: 0 };
  lastParse?: ParseUpdate;
  get retainedStreams(): number { return this.streams.size; }
  releaseStream(id: string): void { this.streams.delete(id); }
  retainStreams(ids: ReadonlySet<string>): void {
    for (const id of this.streams.keys()) if (!ids.has(id)) this.streams.delete(id);
  }
  clearStreams(): void { this.streams.clear(); }
  constructor(private readonly invalidate: () => void = () => {}) {}

  async loadHighlighter(): Promise<void> {
    return this.loading ??= import("./highlight.js").then((module) => {
      this.highlight = module.highlight; this.highlightVersion++; this.invalidate();
    });
  }

  blocks(md: string, options: MarkdownOptions): MarkdownBlock[] {
    const streamId = options.blockId ?? "markdown";
    const incremental = options.streaming && options.incremental !== false;
    const parser = incremental ? this.streams.get(streamId) ?? new IncrementalMarkdownLexer() : new IncrementalMarkdownLexer();
    const { tokens, linksKey: links } = parser.update(md, !incremental);
    this.lastParse = parser.lastUpdate;
    const stats = this.parseStats;
    stats.fullRuns += Number(this.lastParse.mode === "full");
    stats.incrementalRuns += Number(this.lastParse.mode === "incremental");
    stats.reusedRuns += Number(this.lastParse.mode === "reuse");
    stats.inputCharacters += this.lastParse.inputCharacters;
    stats.parsedCharacters += this.lastParse.parsedCharacters;
    stats.reusedTokens += this.lastParse.reusedTokens;
    if (incremental) this.streams.set(streamId, parser, parser.retainedCharacters * 6);
    else this.releaseStream(streamId);
    return tokens.filter((token) => token.type !== "def").map((token, index, all) => {
      const active = Boolean(options.streaming && index === all.length - 1);
      const id = `${options.blockId ?? "markdown"}:${index}`;
      const context = JSON.stringify([links, options.themeId, active, this.highlightVersion, options.cwd, options.home, Boolean(options.hyperlinks)]);
      let memo = this.tokenKeys.get(token);
      if (memo?.context !== context) {
        memo = { context, key: JSON.stringify([token.raw, context]) };
        this.tokenKeys.set(token, memo);
      }
      const key = memo.key;
      return { id, key, render: (width) => {
        const cacheKey = JSON.stringify([key, width]);
        // The active block may need a new highlight after the throttle expires.
        const cached = active ? undefined : this.cache.get(cacheKey);
        if (cached) return cached.map((line) => ({ ...line, blockId: id }));
        const lines = this.layout(token, Math.max(1, width), active, options.now ?? Date.now(), id, options);
        if (!active) this.cache.set(cacheKey, lines, cacheKey.length + lines.reduce((n, l) => n + l.spans.reduce((m, s) => m + s.text.length, 0) * 2, 0));
        return lines.map((line) => ({ ...line, blockId: id }));
      } };
    });
  }

  render(md: string, options: MarkdownOptions): StyledLine[] {
    return this.blocks(md, options).flatMap((block) => [...block.render(options.width)]);
  }

  private layout(token: Token, width: number, active: boolean, now: number, id: string, options: MarkdownOptions): StyledLine[] {
    switch (token.type) {
      case "space": return [{ spans: [] }];
      case "hr": return [{ spans: [{ text: "─".repeat(width), style: { fg: "muted" } }] }];
      case "heading": return wrapSpans(inline(token.tokens ?? [], { fg: "heading", bold: true, underline: token.depth === 1 }, options), width);
      case "paragraph": case "text": return wrapSpans(token.tokens ? inline(token.tokens, {}, options) : [{ text: token.text }], width);
      case "blockquote": {
        const prefix = width > 2 ? "│ " : "";
        return prefixLines((token.tokens ?? []).flatMap((child: Token) => this.layout(child, Math.max(1, width - displayWidth(prefix)), active, now, id, options)), prefix);
      }
      case "list": return (token as Tokens.List).items.flatMap((item, index) => {
        const marker = item.task ? item.checked ? "[x] " : "[ ] " : token.ordered ? `${Number(token.start) + index}. ` : "• ";
        const prefix = displayWidth(marker) < width ? marker : "";
        return prefixLines(item.tokens.flatMap((child) => this.layout(child, Math.max(1, width - displayWidth(prefix)), active, now, id, options)), prefix, " ".repeat(displayWidth(prefix)));
      });
      case "code": {
        const code = token as Tokens.Code;
        const language = code.lang?.split(/\s/)[0]?.toLowerCase() ?? "";
        const customFence = options.renderCodeFence?.(language, code.text, width);
        if (customFence) return customFence;
        const closed = code.codeBlockStyle === "indented" || /\n {0,3}(`{3,}|~{3,})[ \t]*\n?$/.test(code.raw);
        const growing = active && !closed;
        let spans: StyledSpan[] = [{ text: code.text, style: { fg: "code" } }];
        if (language === "diff") {
          spans = code.text.split("\n").flatMap((line, index) => [{ text: (index ? "\n" : "") + line, style: { fg: line.startsWith("+") ? "diffAdd" : line.startsWith("-") ? "diffDel" : "code" } }]);
        } else if (language && !(growing && (code.text.split("\n").length > 200 || code.text.length > 20_000))) {
          if (!this.highlight) void this.loadHighlighter();
          else {
            const key = JSON.stringify([language, code.text]);
            const cached = this.codeCache.get(key);
            const timeKey = id + language;
            const last = this.codeTimes.get(timeKey);
            if (cached) spans = cached;
            else if (!growing || !last || now - last.at >= 65) {
              spans = this.highlight(code.text, language);
              this.codeCache.set(key, spans, key.length * 2);
              this.codeTimes.set(timeKey, { at: now, text: code.text, spans }, code.text.length * 2);
            } else if (code.text.startsWith(last.text)) {
              spans = [...last.spans, { text: code.text.slice(last.text.length), style: { fg: "code" } }];
            }
          }
        }
        const fence = (text: string): StyledLine[] => wrapSpans([{ text, style: { fg: "muted" } }], width).map((line) => ({ spans: [], gutter: line.spans }));
        return [...fence(`\`\`\`${language}`), ...wrapSpans(spans, width, false), ...(!growing ? fence("```") : [])];
      }
      case "table": return renderTable(token as Tokens.Table, width, (cell) => inline(cell.tokens, cell.header ? { fg: "heading" } : {}, options));
      default: return wrapSpans([{ text: "text" in token && typeof token.text === "string" ? token.text : token.raw }], width);
    }
  }

}

const defaultRenderer = new MarkdownRenderer();
export function renderMarkdownLines(md: string, options: MarkdownOptions): StyledLine[] {
  return defaultRenderer.render(md, options);
}
