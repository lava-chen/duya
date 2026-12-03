import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { TerminalDriver, AltOverlaySurface } from "../../../engine/index.js";
import { decodeImage, imageDimensions, ImageResources, MAX_IMAGE_BYTES } from "./resource.js";
import { ImagePreview, imageSequence } from "./preview.js";
import { resolveLink } from "../../../links/target.js";

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhGQAAAAASUVORK5CYII=', 'base64');
afterEach(() => vi.unstubAllGlobals());

it('recognizes images by their bytes and rejects oversized or malformed resources', () => {
  const image = decodeImage(png);
  expect(image).toMatchObject({ mime: 'image/png', width: 1, height: 1, bytes: png.length });
  expect(Buffer.from(image.data, 'base64')).toEqual(png);
  expect(imageDimensions(Buffer.from('GIF89a\x02\x00\x03\x00', 'binary'))).toMatchObject({ width: 2, height: 3, mime: 'image/gif' });
  expect(() => decodeImage(Buffer.from('<svg>not a raster</svg>'))).toThrow('PNG, JPEG and GIF');
  expect(() => decodeImage(new Uint8Array(MAX_IMAGE_BYTES + 1))).toThrow('5 MiB');
  const huge = Buffer.from(png); huge.writeUInt32BE(100_000, 16);
  huge.writeUInt32BE(100_000, 20);
  expect(() => decodeImage(huge)).toThrow('dimensions');
});
it('reads local images on demand and observes cancellation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'duya-image-'));
  const resources = new ImageResources();
  try {
    await writeFile(join(directory, 'plot.png'), png);
    const target = resolveLink('plot.png', { cwd: directory })!;
    expect(await resources.load(target)).toMatchObject({ width: 1, height: 1 });
    const abort = new AbortController(); abort.abort();
    await expect(resources.load(target, abort.signal)).rejects.toThrow();
  } finally { resources.clear(); await rm(directory, { recursive: true, force: true }); }
});
it('bounds streamed responses, validates actual content and caches remote images', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(png));
  vi.stubGlobal('fetch', fetch);
  const resources = new ImageResources();
  const target = resolveLink('https://example.com/plot.png')!;
  expect((await resources.load(target)).mime).toBe('image/png');
  await resources.load(target); expect(fetch).toHaveBeenCalledTimes(1);
  resources.clear();
  fetch.mockResolvedValueOnce(new Response(new Uint8Array(MAX_IMAGE_BYTES + 1)));
  await expect(resources.load(target)).rejects.toThrow('5 MiB');
  fetch.mockResolvedValueOnce(new Response('<html>not an image</html>'));
  await expect(resources.load(target)).rejects.toThrow('PNG, JPEG and GIF');
  fetch.mockResolvedValueOnce(new Response('', { status: 404 }));
  await expect(resources.load(target)).rejects.toThrow('404');
});
it('emits bounded graphics chunks and repaints only on resize or resource changes', () => {
  const image = decodeImage(png);
  const large = { ...image, data: Buffer.concat(Array.from({ length: 1000 }, () => png)).toString('base64') };
  const sequence = imageSequence(large, 'kitty', 42, 40, 10);
  const chunks = [...sequence.matchAll(/\x1b_G([^;]+);([^\x1b]*)\x1b\\/g)];
  expect(chunks.map((chunk) => chunk[2]).join('')).toBe(large.data);
  expect(chunks.every((chunk) => chunk[2].length <= 4096)).toBe(true);
  expect(chunks[0][1]).toContain('q=2'); expect(chunks.at(-1)![1]).toContain('m=0');
  const iterm = imageSequence(image, 'iterm2', 42, 40, 10);
  expect(iterm).toContain('MultipartFile=inline=1'); expect(iterm).toContain('FileEnd');
  const preview = new ImagePreview(resolveLink('/tmp/image.png')!, { images: 'kitty', hyperlinks: true });
  expect(preview.render(40, 12, {}, true).graphics).toBe('');
  preview.resource = image;
  const first = preview.render(40, 12, {}, true);
  expect(first.graphics).toContain('a=T'); expect(first.frame.lines).toHaveLength(12);
  expect(preview.render(40, 12, {}, true).graphics).toBe('');
  const resized = preview.render(30, 10, {}, true);
  expect(resized.before).toContain('a=d'); expect(resized.graphics).toContain('a=T');
  expect(preview.close()).toContain('a=d'); expect(preview.abort.signal.aborted).toBe(true);
  expect(preview.close()).toBe('');
});
it('keeps an external-open action when a Kitty terminal cannot decode the format', () => {
  const preview = new ImagePreview(resolveLink('https://example.com/a.jpg')!, { images: 'kitty', hyperlinks: true });
  preview.resource = { mime: 'image/jpeg', data: '', bytes: 0, width: 10, height: 10 };
  const result = preview.render(40, 12, {}, true);
  expect(result.graphics).toBe('');
  expect(result.frame.lines.flatMap((line) => line.spans).some((span) => span.hit?.id === 'image-open')).toBe(true);
});

it('preserves dismissal and open actions when a long error fills a short viewport', () => {
  const preview = new ImagePreview(resolveLink('/tmp/image.png')!, { images: 'kitty', hyperlinks: true });
  preview.error = 'An image could not be loaded because '.repeat(50);
  for (const height of [1, 2, 3, 5]) {
    const { frame, graphics } = preview.render(32, height, {}, true);
    expect(frame.lines).toHaveLength(height);
    expect(frame.lines.at(-1)?.spans.map((span) => span.text).join('')).toContain('Esc Close');
    expect(frame.lines.at(-1)?.spans.some((span) => span.hit?.id === 'image-open')).toBe(true);
    expect(graphics).toBe('');
  }
});

it('replaces a rendered image without relying on a viewport resize', () => {
  const preview = new ImagePreview(resolveLink('/tmp/image.png')!, { images: 'kitty', hyperlinks: true });
  preview.resource = decodeImage(png);
  expect(preview.render(40, 12, {}, true).graphics).toContain('a=T');
  preview.resource = { ...decodeImage(png), width: 2 };
  const replacement = preview.render(40, 12, {}, true);
  expect(replacement.before).toContain('a=d');
  expect(replacement.graphics).toContain('a=T');
  preview.error = 'Could not reload image';
  const failed = preview.render(40, 12, {}, true);
  expect(failed.before).toContain('a=d');
  expect(failed.graphics).toBe('');
});

it('rejects image control text and invalid placement before emitting a protocol sequence', () => {
  const resource = decodeImage(png);
  expect(() => imageSequence({ ...resource, data: '\x1b]52;c;bad\x07' }, 'kitty', 1, 40, 10)).toThrow('payload');
  expect(() => imageSequence(resource, 'iterm2', 1, NaN, 10)).toThrow('placement');
});

it('cleans image placements before terminal writes are disabled by a signal', () => {
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, isPaused: () => true,
    setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
  });
  const writes: string[] = [];
  const output = Object.assign(new EventEmitter(), { isTTY: true, write: (text: string) => { writes.push(text); return true; } });
  const preview = new ImagePreview(resolveLink('/tmp/image.png')!, { images: 'kitty', hyperlinks: true });
  preview.resource = decodeImage(png);
  const before = new Set(process.listeners('SIGTERM'));
  const signal = vi.fn();
  const surface = new AltOverlaySurface((text) => terminal.write(text));
  const terminal = new TerminalDriver({
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    onEvent: vi.fn(), onResize: vi.fn(), onSignal: signal,
    restoreSurface: () => { terminal.write(preview.close()); surface.close(); },
  });
  try {
    terminal.start();
    const frame = preview.render(40, 12, {}, true);
    surface.render(frame.frame);
    terminal.write(frame.graphics);
    const handler = process.listeners('SIGTERM').find((listener) => !before.has(listener))!;
    handler('SIGTERM');
    expect(signal).toHaveBeenCalledWith('SIGTERM');
    const stream = writes.join('');
    expect(stream.indexOf('a=d')).toBeGreaterThan(stream.indexOf('a=T'));
    expect(stream.indexOf('a=d')).toBeLessThan(stream.indexOf('\x1b[?1049l'));
    expect(preview.abort.signal.aborted).toBe(true);
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(process.listeners('SIGTERM')).toEqual([...before]);
  } finally { terminal.close(); }
});
