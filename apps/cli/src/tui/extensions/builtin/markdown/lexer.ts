import { Marked, type Links, type Token, type TokensList } from "marked";
import cjkFriendly from "marked-cjk-friendly";
import { sanitizeText } from "../../../engine/text/sanitize.js";

export interface ParseUpdate {
  mode: "full" | "incremental" | "reuse";
  reason: "initial" | "append" | "unchanged" | "rewrite" | "references" | "final";
  inputCharacters: number;
  parsedCharacters: number;
  checkpoint: number;
  reusedTokens: number;
}
export interface ParsedMarkdown { tokens: TokensList; linksKey: string }

/** A fresh Lexer per pass avoids sharing Marked's mutable tokenizer state. */
export function createMarkdownLexer(): Marked {
  return new Marked({ gfm: true }, cjkFriendly());
}

function linksKey(links: Links): string {
  return JSON.stringify(Object.entries(links).sort(([a], [b]) => a.localeCompare(b)));
}

interface Checkpoint { offset: number; tokenCount: number; links: Links }

export class IncrementalMarkdownLexer {
  private readonly marked = createMarkdownLexer();
  private source = "";
  private parsed?: ParsedMarkdown;
  private checkpoint: Checkpoint = { offset: 0, tokenCount: 0, links: Object.create(null) as Links };
  lastUpdate: ParseUpdate = { mode: "full", reason: "initial", inputCharacters: 0, parsedCharacters: 0, checkpoint: 0, reusedTokens: 0 };

  get retainedCharacters(): number { return this.source.length; }

  update(markdown: string, final = false): ParsedMarkdown {
    // Sanitize the complete buffer: a later OSC terminator can change what was
    // visible in an earlier partial buffer. Checkpoints refer to sanitized text.
    const source = sanitizeText(markdown.replace(/\r\n?/g, "\n"));
    const previous = this.parsed;
    if (!final && previous && source === this.source) {
      this.lastUpdate = { mode: "reuse", reason: "unchanged", inputCharacters: source.length, parsedCharacters: 0, checkpoint: this.checkpoint.offset, reusedTokens: previous.tokens.length };
      return previous;
    }
    let reason: ParseUpdate["reason"] = final ? "final" : !previous ? "initial" : source.startsWith(this.source) ? "append" : "rewrite";
    const checkpoint = this.checkpoint;
    let tokens: TokensList;
    let parsedCharacters: number;
    let incremental = false;
    if (!final && previous && reason === "append" && checkpoint.offset > 0) {
      const lexer = new this.marked.Lexer(this.marked.defaults);
      Object.assign(lexer.tokens.links, checkpoint.links);
      const tail = source.slice(checkpoint.offset);
      const suffix = lexer.lex(tail);
      parsedCharacters = tail.length;
      if (linksKey(suffix.links) === previous.linksKey) {
        tokens = previous.tokens.slice(0, checkpoint.tokenCount).concat(suffix) as TokensList;
        tokens.links = suffix.links;
        incremental = true;
      } else {
        // New/changed definitions can alter inline tokens anywhere in the document.
        reason = "references";
        tokens = this.marked.lexer(source);
        parsedCharacters += source.length;
      }
    } else {
      tokens = this.marked.lexer(source);
      parsedCharacters = source.length;
    }
    this.source = source;
    this.parsed = { tokens, linksKey: linksKey(tokens.links) };
    this.lastUpdate = {
      mode: incremental ? "incremental" : "full", reason,
      inputCharacters: source.length, parsedCharacters,
      checkpoint: incremental ? checkpoint.offset : 0,
      reusedTokens: incremental ? checkpoint.tokenCount : 0,
    };
    if (!incremental) this.checkpoint = { offset: 0, tokenCount: 0, links: Object.create(null) as Links };
    if (!final) this.advanceCheckpoint();
    return this.parsed;
  }

  private advanceCheckpoint(): void {
    const tokens = this.parsed!.tokens;
    // Leave the final two substantive blocks mutable. The earlier block is
    // lookbehind for setext headings, incomplete interrupting markers, and list
    // continuations. Nested containers stay whole; never resume inside them.
    let mutable = tokens.length;
    let substantive = 0;
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (tokens[i].type === "space") continue;
      mutable = i;
      if (++substantive === 2) break;
    }
    if (substantive < 2) {
      this.checkpoint = { offset: 0, tokenCount: 0, links: Object.create(null) as Links };
      return;
    }
    if (mutable < this.checkpoint.tokenCount) {
      this.checkpoint = { offset: 0, tokenCount: 0, links: Object.create(null) as Links };
    }
    // Raw token concatenation is not guaranteed for duplicate definitions or
    // normalized container text. Stop at the first ambiguity instead of guessing
    // a source offset or skipping source text that Marked did not retain.
    let { offset, tokenCount } = this.checkpoint;
    const links: Links = Object.assign(Object.create(null), this.checkpoint.links);
    while (tokenCount < mutable) {
      const token = tokens[tokenCount];
      if (!token.raw || !this.source.startsWith(token.raw, offset)) break;
      let inlineHtml = false;
      const discovered: Links = Object.create(null) as Links;
      this.marked.walkTokens([token], (child: Token) => {
        // Marked carries inline HTML link/raw-block flags across paragraphs.
        // Keep their opening token in the reparsed suffix rather than trying to
        // reconstruct undocumented inline state from an already rendered tree.
        if (child.type === "html" && !child.block) inlineHtml = true;
        if (child.type === "def" && typeof child.tag === "string" && typeof child.href === "string" && !Object.hasOwn(discovered, child.tag)) {
          discovered[child.tag] = { href: child.href, title: child.title };
        }
      });
      if (inlineHtml) break;
      for (const [tag, definition] of Object.entries(discovered)) if (!Object.hasOwn(links, tag)) links[tag] = definition;
      offset += token.raw.length;
      tokenCount++;
    }
    this.checkpoint = { offset, tokenCount, links };
  }
}
