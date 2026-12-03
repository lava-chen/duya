import stringWidth from "string-width";
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function graphemeWidth(text: string): number {
  return stringWidth(text);
}

/** Control bytes are rendered visibly and never interpreted as terminal instructions. */
export function printable(text: string): string {
  return text.replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f]/g, "\ufffd");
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
      row += glyph.width > width ? "\ufffd" : glyph.text;
      used += Math.min(glyph.width, width);
    }
    rows.push(row);
  }
  return rows;
}
