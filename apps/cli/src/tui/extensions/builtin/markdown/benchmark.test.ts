import { expect, it } from "vitest";
import { Marked } from "marked";
import cjkFriendly from "marked-cjk-friendly";
import { MarkdownRenderer } from "./renderer.js";
import { LineDocument } from "../../../rendering/document.js";

it("records a 10,000-character streaming baseline", async () => {
  const renderer = new MarkdownRenderer(); await renderer.loadHighlighter();
  const lexer = new Marked({ gfm: true }, cjkFriendly());
  const source = Array.from({ length: 120 }, (_, index) => `## 中文 Heading ${index}\n\nA paragraph ${index} with **bold** 和 emoji 👩‍💻。\n\n\`\`\`ts\n/* comment ${index} */\nconst value = "中文";\n\`\`\`\n\n`).join('').slice(0, 10_000);
  const parse: number[] = [], frames: number[] = [];
  const document = new LineDocument(); document.resize(80);
  for (let end = 20; end <= source.length; end += 20) {
    const text = source.slice(0, end);
    let start = performance.now(); lexer.lexer(text); parse.push(performance.now() - start);
    start = performance.now();
    document.setBlocks(renderer.blocks(text, { width: 80, streaming: true, incremental: false, blockId: 'benchmark', now: end }));
    expect(document.getLinesFromEnd(0, 24).length).toBeLessThanOrEqual(24);
    frames.push(performance.now() - start);
  }
  const stats = (samples: number[]) => {
    samples.sort((a, b) => a - b);
    return { medianMs: +samples[Math.floor(samples.length / 2)].toFixed(3), p95Ms: +samples[Math.floor(samples.length * .95)].toFixed(3), maxMs: +samples.at(-1)!.toFixed(3) };
  };
  console.info(JSON.stringify({ characters: source.length, deltaCharacters: 20, frames: frames.length, lexer: stats(parse), layout: stats(frames), cachedBlocks: renderer.cache.size }));
  expect(source.length).toBe(10_000);
  expect(renderer.cache.size).toBeLessThanOrEqual(750);
});

it.each([10_000, 100_000])('compares full and checkpoint lexing over %i streaming characters', async (characters) => {
  const checkpoint = new MarkdownRenderer(), full = new MarkdownRenderer();
  await Promise.all([checkpoint.loadHighlighter(), full.loadHighlighter()]);
  const source = Array.from({ length: 1200 }, (_, index) => `## 中文 Heading ${index}\n\nA paragraph ${index} with **bold** 和 emoji 👩‍💻。\n\n\`\`\`ts\n/* comment ${index} */\nconst value = "中文";\n\`\`\`\n\n`).join('').slice(0, characters);
  const delta = characters / 500;
  const run = (renderer: MarkdownRenderer, incremental: boolean) => {
    const document = new LineDocument(); document.resize(80);
    const timings: number[] = [];
    let lines = document.getLinesFromEnd(0, 24);
    for (let end = delta; end <= source.length; end += delta) {
      const start = performance.now();
      document.setBlocks(renderer.blocks(source.slice(0, end), { width: 80, streaming: true, incremental, blockId: 'benchmark', now: end }));
      lines = document.getLinesFromEnd(0, 24);
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    return { lines, medianMs: +timings[250].toFixed(3), p95Ms: +timings[475].toFixed(3), maxMs: +timings[499].toFixed(3), parsedCharacters: renderer.parseStats.parsedCharacters, incrementalRuns: renderer.parseStats.incrementalRuns };
  };
  const baseline = run(full, false), optimized = run(checkpoint, true);
  expect(optimized.lines).toEqual(baseline.lines);
  expect(optimized.parsedCharacters).toBeLessThan(baseline.parsedCharacters * .1);
  const { lines: _a, ...fullStats } = baseline, { lines: _b, ...checkpointStats } = optimized;
  console.info(JSON.stringify({ characters, updates: 500, full: fullStats, checkpoint: checkpointStats }));
});
