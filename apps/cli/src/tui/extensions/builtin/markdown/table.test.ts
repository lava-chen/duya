import { expect, it } from "vitest";
import { MarkdownRenderer } from "./renderer.js";
import { displayWidth } from "../../../rendering/width.js";
import { serializeLines } from "../../../rendering/ansi.js";

const plain = (source: string, width: number) => serializeLines(new MarkdownRenderer().render(source, { width }), { theme: {}, color: false });

it.each([20, 40, 80, 120])('retains a compact two-column framed table at %i columns', (width) => {
  const lines = plain('| 状态 | 说明 |\n| --- | --- |\n| 完成 | 一段很长的中文说明 mixed English words |\n| 等待 | 短说明 |', width);
  expect(lines[0]).toMatch(/^┌/); expect(lines.at(-1)).toMatch(/┘$/);
  expect(lines.filter((line) => line.startsWith('├'))).toHaveLength(2);
  const frameWidth = displayWidth(lines[0]);
  for (const line of lines) expect(displayWidth(line)).toBe(frameWidth);
  expect(frameWidth).toBeLessThanOrEqual(width);
  expect(lines.join('')).not.toContain('�');
});
it('sizes short labels naturally and preserves alignment and unbroken content', () => {
  const lines = plain('| A | B | C |\n| :--- | :---: | ---: |\n| x | y | z |\n| longlonglong | 中 | 123 |', 40);
  expect(lines.every((line) => displayWidth(line) <= 40)).toBe(true);
  expect(lines.find((line) => line.includes('x'))).toContain('│ x            │ y  │   z │');
  const narrow = plain('| Key | Value |\n| --- | --- |\n| id | abcdefghijklmnopqrstuvwxyz0123456789 |', 20);
  const body = narrow.filter((line) => line.startsWith('│')).slice(1).map((line) => line.split('│')[2].trim()).join('');
  expect(body).toBe('abcdefghijklmnopqrstuvwxyz0123456789');
});
it('retains headers even without rows and degrades only when the frame cannot fit', () => {
  expect(plain('| A | B |\n| --- | --- |', 20).join('\n')).toContain('│ A │ B │');
  const tiny = plain('| 中文 | 内容 |\n| --- | --- |\n| 数据 | 结果 |', 5);
  expect(tiny.every((line) => displayWidth(line) <= 5)).toBe(true);
  expect(tiny.join('')).toContain('中文');
});
it('keeps code content and copy output free of decorative side bars', () => {
  const renderer = new MarkdownRenderer();
  const lines = renderer.render('```ts\nconst x = 1;\n  indented();\n```', { width: 40 });
  expect(serializeLines(lines, { theme: {}, color: false, decorations: false })).toEqual(['', 'const x = 1;', '  indented();', '']);
  expect(serializeLines(lines, { theme: {}, color: false }).join('\n')).not.toContain('│');
  const spans = renderer.render('~~deleted~~', { width: 40 })[0].spans;
  expect(spans.some((span) => span.style?.strikethrough)).toBe(true);
});
