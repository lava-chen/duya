import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { resolveLink, isLinkTarget } from "./target.js";
import { openCommand } from "../extensions/builtin/links/open.js";
import { LinkClick } from "./click.js";
import { MarkdownRenderer } from "../extensions/builtin/markdown/renderer.js";
import { composeGrid, diffGrid, serializeCells, InputParser } from "../engine/index.js";
import { terminalCapabilities } from "../engine/terminal/capabilities.js";

const context = { cwd: '/tmp/project', home: '/tmp/home', hyperlinks: true };

describe('link targets', () => {
  it('resolves relative files, spaces, home and line/column references', () => {
    const expected = { kind: 'file', href: 'file:///tmp/project/src/a.ts#L12C4', path: '/tmp/project/src/a.ts', line: 12, column: 4 };
    expect(resolveLink('src/a.ts:12:4', context)).toEqual(expected);
    expect(resolveLink('src/a.ts#L12C4', context)).toEqual(expected);
    expect(resolveLink('file:///tmp/project/src/a.ts#L12C4', context)).toEqual(expected);
    expect(resolveLink('a%20b.ts', context)?.href).toBe('file:///tmp/project/a%20b.ts');
    expect(resolveLink('~/a.ts', context)?.href).toBe('file:///tmp/home/a.ts');
    expect(resolveLink('src/a.ts')).toBeUndefined();
    expect(isLinkTarget(expected)).toBe(true);
    expect(isLinkTarget({ ...expected, line: 999 })).toBe(false);
  });
  it.each(['javascript:alert(1)', 'javascript:1', 'data:image/png;base64,x', 'command:run', 'file://remote/a', 'https://user:pass@example.com:80', 'https://x/\x1b]52;c;y\x07', 'a%1bb.ts', 'src/a.ts:0', '#anchor'])('rejects unsupported or invalid target %s', (value) => {
    expect(resolveLink(value, context)).toBeUndefined();
  });
  it('preserves href and click metadata through wraps, grids and dirty patches', () => {
    const renderer = new MarkdownRenderer();
    const lines = renderer.render('[configuration](src/a.ts:12:4) and [website](https://example.com)', { width: 14, ...context });
    expect(lines.map((line) => line.spans.map((span) => span.text).join('')).join('')).not.toContain('file://');
    const grid = composeGrid(14, lines, {}, [], true, true);
    expect(grid.hits.flat().some((hit) => hit?.meta.id === 'link')).toBe(true);
    const serialized = grid.cells.map((cells) => serializeCells(cells));
    expect(serialized.some((line) => line.includes('\x1b]8;;file:///tmp/project/src/a.ts#L12C4\x1b\\'))).toBe(true);
    for (const line of serialized.filter((line) => line.includes('\x1b]8;;file:'))) expect(line).toContain('\x1b]8;;\x1b\\');
    const changed = renderer.render('[configuration](src/b.ts:12:4) and [website](https://example.com)', { width: 14, ...context });
    expect(diffGrid(grid, composeGrid(14, changed, {}, [], true, true)).some((patch) => patch.text.includes('src/b.ts'))).toBe(true);
    const plainGrid = composeGrid(14, lines, {}, [], false, false);
    expect(plainGrid.cells.flat().every((cell) => !cell.href && cell.style === '\x1b[0m')).toBe(true);
  });
  it('shows destinations without OSC and keeps image links openable', () => {
    const renderer = new MarkdownRenderer();
    const lines = renderer.render('[config](src/a.ts) ![plot](results/plot.png)', { width: 80, ...context, hyperlinks: false });
    const text = lines.flatMap((line) => line.spans).map((span) => span.text).join('');
    expect(text).toContain('config (src/a.ts)'); expect(text).toContain('[Image: plot] (results/plot.png)');
    expect(lines.flatMap((line) => line.spans).some((span) => span.hit?.id === 'image' && isLinkTarget(span.hit.data))).toBe(true);
  });
  it('constructs opener arguments without a shell and preserves configured editor positions', () => {
    const target = resolveLink('src/a.ts:12:4', context)!;
    expect(openCommand(target, 'linux', 'code')).toEqual({ command: 'code', args: ['--goto', '/tmp/project/src/a.ts:12:4'] });
    expect(openCommand(target, 'linux')).toEqual({ command: 'xdg-open', args: ['/tmp/project/src/a.ts'] });
    const special = resolveLink('./a;touch danger.ts', context)!;
    expect(openCommand(special, 'darwin').args).toEqual(['/tmp/project/a;touch danger.ts']);
    expect(openCommand({ kind: 'web', href: 'https://example.com/' }, 'win32').command).toBe('rundll32.exe');
    expect(() => openCommand({ kind: 'web', href: 'javascript:run' }, 'linux')).toThrow();
    expect(pathToFileURL('/tmp/project/a b.ts').href).toBe('file:///tmp/project/a%20b.ts');
  });
  it('activates on release and cancels a drag, wheel or shift selection', () => {
    const click = new LinkClick();
    const hit = { meta: { id: 'link', data: resolveLink('https://example.com') }, localCol: 0, localRow: 0 };
    const events = new InputParser().feed('\x1b[<0;1;1M\x1b[<32;3;1M\x1b[<0;1;1m');
    expect(events[1]).toMatchObject({ action: 'move' });
    expect(events.map((event) => event.type === 'mouse' ? click.handle(event, hit) : undefined)).toEqual([undefined, undefined, undefined]);
    const normal = new InputParser().feed('\x1b[<0;1;1M\x1b[<0;1;1m');
    const result = normal.map((event) => event.type === 'mouse' ? click.handle(event, hit) : undefined);
    expect(result[1]).toMatchObject({ id: 'link' });
    expect(click.handle({ type: 'mouse', action: 'press', button: 0, row: 0, col: 0, shift: true }, hit)).toBeUndefined();
  });
  it('detects conservative capabilities with explicit overrides', () => {
    expect(terminalCapabilities({ TERM: 'xterm-kitty' })).toEqual({ images: 'kitty', hyperlinks: true });
    expect(terminalCapabilities({ TERM_PROGRAM: 'iTerm.app' })).toEqual({ images: 'iterm2', hyperlinks: true });
    expect(terminalCapabilities({ TERM: 'xterm-kitty', TMUX: 'yes' })).toEqual({ images: null, hyperlinks: false });
    expect(terminalCapabilities({ DUYA_IMAGES: 'kitty', DUYA_HYPERLINKS: '1' })).toEqual({ images: 'kitty', hyperlinks: true });
    expect(terminalCapabilities({})).toEqual({ images: null, hyperlinks: false });
  });
});
