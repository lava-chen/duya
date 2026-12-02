/** Bounded by retained source/output size as well as block count. */
export class MarkdownBlockCache<T> {
  private entries = new Map<string, { value: T; cost: number }>();
  private cost = 0;
  hits = 0;
  misses = 0;
  constructor(readonly maxEntries = 750, readonly maxCost = 2_000_000) {}
  keys(): IterableIterator<string> { return this.entries.keys(); }
  get size(): number { return this.entries.size; }
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) { this.misses++; return undefined; }
    this.entries.delete(key); this.entries.set(key, entry); this.hits++;
    return entry.value;
  }
  delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry) { this.cost -= entry.cost; this.entries.delete(key); }
  }
  clear(): void { this.entries.clear(); this.cost = 0; }
  set(key: string, value: T, cost = key.length): void {
    const previous = this.entries.get(key);
    if (previous) { this.cost -= previous.cost; this.entries.delete(key); }
    if (cost > this.maxCost) return;
    this.entries.set(key, { value, cost }); this.cost += cost;
    while (this.entries.size > this.maxEntries || this.cost > this.maxCost) {
      const oldest = this.entries.keys().next().value!;
      this.cost -= this.entries.get(oldest)!.cost;
      this.entries.delete(oldest);
    }
  }
}
