import { describe, expect, it } from "vitest";
import { MarkdownRenderer } from "./renderer.js";
import { MarkdownBlockCache } from "../../../rendering/cache.js";
import { serializeLines } from "../../../rendering/ansi.js";
import { displayWidth } from "../../../rendering/width.js";
import { markdownTheme } from "./theme.js";
import { sanitizeText, type StyledLine } from "../../../engine/index.js";

const plain = (lines: readonly StyledLine[]) => lines.map((line) => [...(line.gutter ?? []), ...line.spans].map((span) => span.text).join(""));
const fixture = '# 标题 Heading\n\n这是**“重要”**内容，👩‍💻 emoji 与 é 组合。\n\n> 引用里有 **粗体 words** 和 `inline code`。\n\n1. 列表内容 '.repeat(1) + '很长的一句话 mixed English '.repeat(5) + '\n   - nested item\n\n```python\n"""multiline\nstring"""\nprint("中文")\n```\n\n| Name | Description |\n| --- | --- |\n| Duya | A long description 中文混排 '.repeat(1) + 'more words '.repeat(6) + '|\n\n[后置链接][ref]\n\n[ref]: https://example.com\n';

describe("Markdown layout", () => {
  it.each([40, 80, 120])("lays out semantic blocks at %i columns", async (width) => {
    const renderer = new MarkdownRenderer(); await renderer.loadHighlighter();
    const lines = renderer.render(fixture, { width });
    for (const line of plain(lines)) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    expect(plain(lines)).toMatchSnapshot();
    expect(lines.flatMap((l) => l.spans).some((s) => s.text.includes('“重要”') && s.style?.bold)).toBe(true);
    expect(lines.some((l) => l.gutter?.length)).toBe(true);
  });

  it("invalidates cached paragraphs when a later reference definition arrives", () => {
    const renderer = new MarkdownRenderer();
    const before = renderer.render('[label][ref]\n\n', { width: 80, streaming: true });
    const after = renderer.render('[label][ref]\n\n[ref]: https://example.com', { width: 80 });
    expect(plain(before).join('')).toContain('[label][ref]');
    expect(plain(after).join('')).toContain('label (https://example.com)');
    renderer.render('[label][ref]\n\n[ref]: https://example.com', { width: 80 });
    expect(renderer.cache.hits).toBeGreaterThan(0);
  });

  it("handles every partial prefix, including unclosed fences and inline constructs", async () => {
    const renderer = new MarkdownRenderer(); await renderer.loadHighlighter();
    const source = '前言 **加粗**\n\n```ts\n/* comment\nstill comment */\nconst s = `中文`;\n```\n\n[link](https://example.com)';
    for (let end = 1; end <= source.length; end++) {
      const lines = renderer.render(source.slice(0, end), { width: 40, streaming: true, now: end * 70 });
      for (const line of plain(lines)) { expect(displayWidth(line)).toBeLessThanOrEqual(40); expect(line).not.toContain('\x1b'); }
    }
    const lines = renderer.render('```ts\n/* comment\nstill comment */\nconst x = 1;\n```', { width: 40 });
    expect(lines.flatMap((l) => l.spans).some((s) => s.text.includes('still comment') && s.style?.fg === 'muted')).toBe(true);
  });

  it("strips untrusted CSI, OSC, C1 and control bytes before lexing and serialization", () => {
    const attack = '\x1b[2Jsafe\x1b]52;c;secret\x07\x9b31mtext\x1bPpayload\x1b\\\x00';
    expect(sanitizeText(attack)).toBe('safetext');
    const renderer = new MarkdownRenderer();
    const lines = renderer.render(attack, { width: 40 });
    expect(serializeLines(lines, { theme: {}, color: false }).join('')).toBe('safetext');
    const serialized = serializeLines([{ spans: [{ text: attack, style: { bold: true } }] }], { theme: {} });
    expect(serialized[0]).toBe('\x1b[0;1msafetext\x1b[0m');
    expect(serializeLines([{ spans: [{ text: 'unsafe', href: 'https://x/\x1b]52;c;y\x07' }] }], { theme: {}, color: false, hyperlinks: true })).toEqual(['unsafe']);
  });

  it("resets styles on every emitted row and excludes gutters for semantic copy", () => {
    const renderer = new MarkdownRenderer();
    const lines = renderer.render('> **long bold text**\n\n```diff\n+ added\n- removed\n```', { width: 10 });
    const output = serializeLines(lines, { theme: markdownTheme(false) });
    expect(output.every((line) => line.endsWith('\x1b[0m'))).toBe(true);
    expect(serializeLines(lines, { theme: {}, color: false, decorations: false }).join('\n')).not.toContain('│');
  });

  it("bounds cache retention and evicts the least recently used block", () => {
    const cache = new MarkdownBlockCache<number>(2, 10);
    cache.set('a', 1); cache.set('b', 2); cache.get('a'); cache.set('c', 3);
    expect(cache.get('b')).toBeUndefined(); expect(cache.get('a')).toBe(1);
    cache.set('huge', 4, 100); expect(cache.size).toBe(2);
  });
});

it('matches full rendering during streaming and isolates parser state per stream', async () => {
  const incremental = new MarkdownRenderer(), full = new MarkdownRenderer();
  await Promise.all([incremental.loadHighlighter(), full.loadHighlighter()]);
  const source = '# heading\n\nparagraph\n\n> quote\n> **bold**\n\n[ref]\n\n```ts\n/* comment\ncontinued */\n```\n\n[ref]: https://example.com\n\nlast';
  for (let end = 1; end <= source.length; end++) {
    const options = { width: 40, streaming: true, blockId: 'first', now: end * 70 };
    expect(incremental.render(source.slice(0, end), options)).toEqual(full.render(source.slice(0, end), { ...options, incremental: false }));
    incremental.render('# second\n\nseparate\n\n' + end, { ...options, blockId: 'second' });
  }
  expect(incremental.parseStats.incrementalRuns).toBeGreaterThan(0);
  expect(incremental.retainedStreams).toBe(2);
  incremental.retainStreams(new Set(['first']));
  expect(incremental.retainedStreams).toBe(1);
  incremental.render(source, { width: 40, blockId: 'first' });
  expect(incremental.lastParse?.reason).toBe('final');
  expect(incremental.retainedStreams).toBe(0);
  for (let i = 0; i < 30; i++) incremental.render('# title\n\nparagraph\n\ntail ' + i, { width: 40, blockId: String(i), streaming: true });
  expect(incremental.retainedStreams).toBe(16);
  incremental.clearStreams();
  expect(incremental.retainedStreams).toBe(0);
});
