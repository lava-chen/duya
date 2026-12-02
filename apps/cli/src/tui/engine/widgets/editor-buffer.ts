import { graphemes } from "../text/grapheme.js";

export interface EditorRow {
  readonly start: number;
  readonly end: number;
  readonly glyphs: readonly { text: string; index: number; width: number }[];
}

export class EditorBuffer {
  text = "";
  cursor = 0;

  insert(text: string): void {
    const clean = text.replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
    this.text = this.text.slice(0, this.cursor) + clean + this.text.slice(this.cursor);
    this.cursor += clean.length;
    for (const glyph of graphemes(this.text)) {
      const end = glyph.index + glyph.text.length;
      if (end > this.cursor) {
        if (glyph.index < this.cursor) this.cursor = end;
        break;
      }
    }
  }

  move(direction: -1 | 1): void {
    if (direction === -1) {
      const last = Array.from(graphemes(this.text.slice(0, this.cursor))).at(-1);
      this.cursor = last?.index ?? 0;
    } else {
      this.cursor += graphemes(this.text.slice(this.cursor)).next().value?.text.length ?? 0;
    }
  }

  remove(direction: -1 | 1): void {
    const old = this.cursor;
    this.move(direction);
    const [start, end] = direction === -1 ? [this.cursor, old] : [old, this.cursor];
    this.text = this.text.slice(0, start) + this.text.slice(end);
    this.cursor = start;
  }

  rows(columns: number): EditorRow[] {
    const width = Math.max(1, columns);
    const rows: EditorRow[] = [];
    let start = 0;
    let used = 0;
    let glyphs: EditorRow["glyphs"][number][] = [];
    const nextRow = (end: number, next: number) => {
      rows.push({ start, end, glyphs });
      start = next;
      used = 0;
      glyphs = [];
    };
    for (const glyph of graphemes(this.text)) {
      if (glyph.text === "\n") {
        nextRow(glyph.index, glyph.index + 1);
        continue;
      }
      const shown = glyph.width > width ? { ...glyph, text: "�", width: 1 } : glyph;
      if (used > 0 && used + shown.width > width) nextRow(glyph.index, glyph.index);
      glyphs.push(shown);
      used += shown.width;
    }
    nextRow(this.text.length, this.text.length);
    return rows;
  }
}
