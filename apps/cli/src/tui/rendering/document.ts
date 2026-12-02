import type { StyledLine } from "../engine/index.js";

/** Fenwick tree: point height updates and line-to-block lookup in O(log blocks). */
export class HeightIndex {
  private tree: number[] = [0];
  private heights: number[] = [];
  reset(heights: readonly number[]): void {
    this.heights = []; this.tree = [0];
    for (const height of heights) this.append(height);
  }
  append(height: number): void {
    const index = this.heights.length + 1;
    const rangeStart = index - (index & -index);
    const sum = this.offset(index - 1) - this.offset(rangeStart);
    this.heights.push(height);
    this.tree.push(sum + height);
  }
  truncate(length: number): void {
    this.heights.length = length;
    this.tree.length = length + 1;
  }
  private add(index: number, delta: number): void {
    for (let i = index + 1; i < this.tree.length; i += i & -i) this.tree[i] += delta;
  }
  set(index: number, height: number): void { this.add(index, height - this.heights[index]); this.heights[index] = height; }
  offset(index: number): number { let sum = 0; for (let i = index; i > 0; i -= i & -i) sum += this.tree[i]; return sum; }
  get total(): number { return this.offset(this.heights.length); }
  blockAt(line: number): number {
    let index = 0, sum = 0;
    let bit = 1;
    while (bit * 2 < this.tree.length) bit *= 2;
    for (; bit; bit >>= 1) {
      const next = index + bit;
      if (next < this.tree.length && sum + this.tree[next] <= line) { index = next; sum += this.tree[next]; }
    }
    return Math.min(index, Math.max(0, this.heights.length - 1));
  }
}

export interface DocumentBlock { id: string; key: string; render(width: number): readonly StyledLine[] }
interface LayoutBlock { block: DocumentBlock; lines: readonly StyledLine[]; width: number }

export class LineDocument {
  readonly heights = new HeightIndex();
  private blocks: LayoutBlock[] = [];
  private width = 80;
  private idleCursor = 0;
  setBlocks(blocks: readonly DocumentBlock[]): void {
    let prefix = 0;
    while (prefix < blocks.length && prefix < this.blocks.length) {
      const old = this.blocks[prefix], block = blocks[prefix];
      if (old.block.id !== block.id || old.block.key !== block.key) break;
      old.block = block;
      prefix++;
    }
    // Stable prefix heights survive streaming updates; rebuild only the changed
    // suffix, including the case where one token turns into several blocks.
    const previous = new Map(this.blocks.slice(prefix).map((item) => [item.block.id, item]));
    this.blocks.length = prefix;
    this.heights.truncate(prefix);
    for (let index = prefix; index < blocks.length; index++) {
      const block = blocks[index], old = previous.get(block.id);
      const item = old?.block.key === block.key ? { ...old, block } : {
        block, lines: block.render(this.width), width: this.width,
      };
      this.blocks.push(item);
      this.heights.append(item.lines.length);
    }
    this.idleCursor = Math.min(this.idleCursor, prefix);
  }
  resize(width: number): void {
    if (width !== this.width) { this.width = Math.max(1, width); this.idleCursor = 0; }
  }
  private layout(index: number): void {
    const item = this.blocks[index];
    if (!item || item.width === this.width) return;
    item.lines = item.block.render(this.width); item.width = this.width;
    this.heights.set(index, item.lines.length);
  }
  get pendingReflow(): boolean { return this.idleCursor < this.blocks.length; }
  get lineCount(): number { return this.heights.total; }
  getVisibleLines(scrollTop: number, viewportHeight: number): StyledLine[] {
    if (!this.blocks.length || viewportHeight <= 0) return [];
    const start = this.heights.blockAt(Math.max(0, scrollTop));
    const local = Math.max(0, scrollTop - this.heights.offset(start));
    const lines: StyledLine[] = [];
    for (let i = start; i < this.blocks.length && lines.length < viewportHeight; i++) {
      this.layout(i);
      lines.push(...this.blocks[i].lines.slice(i === start ? Math.min(local, Math.max(0, this.blocks[i].lines.length - 1)) : 0, (i === start ? local : 0) + viewportHeight - lines.length));
    }
    return lines.slice(0, viewportHeight);
  }
  getLinesFromEnd(offset: number, height: number): StyledLine[] {
    if (!this.blocks.length || height <= 0) return [];
    // Preserve the block/local-line anchor while stale heights are replaced.
    const end = Math.max(0, this.lineCount - offset);
    let index = this.heights.blockAt(Math.max(0, end - 1));
    let localEnd = end - this.heights.offset(index);
    const lines: StyledLine[] = [];
    while (index >= 0 && lines.length < height) {
      const oldLength = this.blocks[index].lines.length;
      this.layout(index);
      const content = this.blocks[index].lines;
      if (localEnd === oldLength) localEnd = content.length;
      localEnd = Math.min(localEnd, content.length);
      const count = Math.min(localEnd, height - lines.length);
      lines.unshift(...content.slice(localEnd - count, localEnd));
      index--; localEnd = index >= 0 ? this.blocks[index].lines.length : 0;
    }
    return lines;
  }
  /** Bounded idle work keeps resize off the critical render path. */
  reflowIdle(budgetMs = 4): boolean {
    const end = performance.now() + budgetMs;
    while (this.idleCursor < this.blocks.length && performance.now() < end) this.layout(this.idleCursor++);
    return this.idleCursor < this.blocks.length;
  }
}
