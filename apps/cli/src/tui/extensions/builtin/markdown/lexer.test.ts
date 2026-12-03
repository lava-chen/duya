import { describe, expect, it } from "vitest";
import { IncrementalMarkdownLexer, createMarkdownLexer } from "./lexer.js";
import { sanitizeText } from "../../../engine/text/sanitize.js";

const fixtures = [
  'para\n#',
  '<a href="https://example.com">inline\n\nparagraph\n\nhttps://auto.example\n\nlast',
  'before <code>raw\n\n**literal**\n\n</code>\n\nlast',
  '# title\n\nparagraph\n\n#foo\n\nnext\n---\n\nend',
  'before\n\n- first\n\n  continued\n  - child\n\n- second\n\nend\n',
  '> quote\n> - list\n>   - nested\n>\n> more\n\nlazy?\n\nend',
  'before\n\n```ts\n/* multiline\ncomment */\n```\n\nnext\n\nlast',
  'before\n\n````ts\n```\nnot closed\n````\n\nend',
  'before\n\n~~~text\n```\n~~~~\n\nend',
  'header | other\n--- | :---:\nvalue | **bold**\n\nnext\n\nlast',
  'para\n\n    indented\n\n    more\n\nend\n',
  '<!-- a\n\ncomment\n-->\n\n<script>\n\nnot markdown\n</script>\n\nend',
  '[link][ref]\n\nmore\n\n[ref]: https://example.com\n  "title"\n\nlast',
  '[ref]: https://first.example\n\n[ref]: https://second.example\n\n[ref]\n\nlast',
  '[missing]\n\n- [ref]: https://example.com\n\n> [nested]: https://nested.example\n\n[ref] [nested]\n\nlast',
  'foo\n\n**inline**\n\n* * *\n\n[a]:\n  <https://example.com>\n  "multi\n  title"\n\n[a]',
  '你好**“粗体”**内容\r\n\r\n# 中英 👩‍💻\r\n\r\ntext é\n\nnext',
  'prefix\n\nnext\n\nlast\x1b]52;c;payload\x1b\\suffix\n\nend',
  '# first\n\n> <div>\n> html\n\noutside\n\nlast',
];
const normalized = (value: string) => sanitizeText(value.replace(/\r\n?/g, '\n'));

function compare(source: string, chunks: number): IncrementalMarkdownLexer {
  const incremental = new IncrementalMarkdownLexer();
  const baseline = createMarkdownLexer();
  for (let end = 1; end <= source.length; end += chunks) {
    const input = source.slice(0, end);
    const result = incremental.update(input);
    expect(result.tokens, `prefix ${end}: ${JSON.stringify(input)}`).toEqual(baseline.lexer(normalized(input)));
  }
  expect(incremental.update(source, true).tokens).toEqual(baseline.lexer(normalized(source)));
  return incremental;
}

describe('checkpoint lexer', () => {
  it.each(fixtures)('matches complete lexing for every prefix: %s', (source) => {
    compare(source, 1); compare(source, 7);
  });

  it('matches complete lexing across deterministic mixed block sequences', () => {
    let random = 1202;
    const next = (n: number) => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return random % n; };
    const pieces = ['# heading\n', '#', 'text\n', '\n', '    code\n', '- item\n', '  child\n', '> quote\n', '---\n', '| cell |\n', '```ts\n', '```\n', '[ref]: https://example.com\n', '[ref]\n', '<div>\n', '</div>\n', '* * *\n', 'raw <a>x\n', 'raw <code>x\n', '[ref]: https://other.example\n'];
    for (let trial = 0; trial < 200; trial++) {
      const source = Array.from({ length: 40 }, () => pieces[next(pieces.length)]).join('');
      compare(source, 5);
    }
  });

  it('reuses prefix token identities and parses a bounded suffix', () => {
    const parser = new IncrementalMarkdownLexer();
    const source = Array.from({ length: 100 }, (_, i) => `paragraph ${i}\n\n`).join('');
    const before = parser.update(source);
    const after = parser.update(source + 'tail');
    expect(parser.lastUpdate.mode).toBe('incremental');
    expect(parser.lastUpdate.parsedCharacters).toBeLessThan(100);
    expect(after.tokens[0]).toBe(before.tokens[0]);
    parser.update(source + 'tail');
    expect(parser.lastUpdate.mode).toBe('reuse');
    expect(parser.lastUpdate.parsedCharacters).toBe(0);
  });

  it('restarts on reference changes, rewrites, truncation and finalization', () => {
    const parser = new IncrementalMarkdownLexer();
    const baseline = createMarkdownLexer();
    const source = '[ref]\n\nparagraph\n\nmore\n\nlast\n\n';
    parser.update(source);
    const updated = source + '[ref]: https://example.com';
    expect(parser.update(updated).tokens).toEqual(baseline.lexer(updated));
    expect(parser.lastUpdate.reason).toBe('references');
    const replaced = updated.replace('paragraph', '- replacement\n  continuation');
    expect(parser.update(replaced).tokens).toEqual(baseline.lexer(replaced));
    expect(parser.lastUpdate.reason).toBe('rewrite');
    expect(parser.update('short').tokens).toEqual(baseline.lexer('short'));
    expect(parser.update('short', true).tokens).toEqual(baseline.lexer('short'));
    expect(parser.lastUpdate.reason).toBe('final');
  });
});
