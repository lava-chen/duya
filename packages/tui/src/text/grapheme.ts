const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const wideRanges = [
  [0x1100, 0x115f], [0x2329, 0x232a], [0x2e80, 0x303e], [0x3040, 0xa4cf],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f],
  [0xff01, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x18dff], [0x1aff0, 0x1b2ff],
  [0x1f200, 0x1f2ff], [0x20000, 0x3fffd],
] as const;

export function graphemeWidth(text: string): number {
  if (/^[\p{Mark}\p{Default_Ignorable_Code_Point}]+$/u.test(text)) return 0;
  if (/\p{Emoji_Presentation}|\u20e3|\ufe0f/u.test(text)) return 2;
  const first = text.codePointAt(0) ?? 0;
  return wideRanges.some(([start, end]) => first >= start && first <= end) ? 2 : 1;
}

/** Control bytes are rendered visibly and never interpreted as terminal instructions. */
export function printable(text: string): string {
  return text.replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f]/g, "�");
}

export function* graphemes(text: string): IterableIterator<{ text: string; width: number; index: number }> {
  for (const { segment, index } of segmenter.segment(text)) {
    yield { text: segment, width: graphemeWidth(segment), index };
  }
}

export function wrapText(text: string, columns: number): string[] {
  const width = Math.max(1, columns);
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    let row = "";
    let used = 0;
    for (const glyph of graphemes(printable(line))) {
      if (used > 0 && used + glyph.width > width) {
        rows.push(row);
        row = "";
        used = 0;
      }
      row += glyph.width > width ? "�" : glyph.text;
      used += Math.min(glyph.width, width);
    }
    rows.push(row);
  }
  return rows;
}
