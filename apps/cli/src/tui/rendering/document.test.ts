import { expect, it, vi } from "vitest";
import { HeightIndex, LineDocument, type DocumentBlock } from "./document.js";

it("indexes zero-height blocks and updates heights", () => {
  const index = new HeightIndex(); index.reset([2, 0, 3, 1]);
  expect(index.total).toBe(6); expect(index.blockAt(2)).toBe(2);
  index.set(0, 4); expect(index.offset(2)).toBe(4); expect(index.blockAt(4)).toBe(2);
});

it("reflows visible blocks first and completes remaining work during idle", () => {
  const render = vi.fn((width: number) => Array.from({ length: width === 80 ? 2 : 4 }, (_, i) => ({ spans: [{ text: String(i) }] })));
  const blocks: DocumentBlock[] = Array.from({ length: 100 }, (_, i) => ({ id: String(i), key: String(i), render }));
  const document = new LineDocument(); document.setBlocks(blocks); render.mockClear();
  document.resize(40);
  expect(document.getVisibleLines(100, 3)).toHaveLength(3);
  expect(render).toHaveBeenCalledTimes(1);
  while (document.reflowIdle(100)) { /* Finish the idle budget. */ }
  expect(document.lineCount).toBe(400);
  render.mockClear(); document.setBlocks(blocks);
  expect(render).not.toHaveBeenCalled();
  expect(document.getLinesFromEnd(0, 3).map((l) => l.spans[0].text)).toEqual(['1', '2', '3']);
  document.setBlocks([]); expect(document.getVisibleLines(0, 20)).toEqual([]);
});

it('appends, truncates and changes suffix heights without resetting the index', () => {
  const document = new LineDocument();
  const block = (id: string, count: number): DocumentBlock => ({ id, key: `${id}:${count}`, render: () => Array.from({ length: count }, () => ({ spans: [{ text: id }] })) });
  const first = block('first', 3), second = block('second', 2);
  document.setBlocks([first, second]);
  const reset = vi.spyOn(document.heights, 'reset');
  document.setBlocks([first, second, block('tail', 5)]);
  expect(document.lineCount).toBe(10);
  document.setBlocks([first, block('second', 4)]);
  expect(document.lineCount).toBe(7);
  expect(document.getVisibleLines(2, 3).map((line) => line.spans[0].text)).toEqual(['first', 'second', 'second']);
  document.setBlocks([first, block('second', 4), block('tail', 1)]);
  expect(document.getLinesFromEnd(0, 3).map((line) => line.spans[0].text)).toEqual(['second', 'second', 'tail']);
  expect(reset).not.toHaveBeenCalled();
});
