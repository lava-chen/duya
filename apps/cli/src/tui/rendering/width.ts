import { graphemes, sanitizeText, type StyledLine, type StyledSpan } from "../engine/index.js";

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

export function displayWidth(text: string): number {
  let width = 0;
  for (const glyph of graphemes(text)) width += glyph.width;
  return width;
}

/** Span boundaries carry styles across wraps without embedding terminal sequences. */
export function wrapSpans(spans: readonly StyledSpan[], columns: number, wordWrap = true): StyledLine[] {
  const width = Math.max(1, Math.floor(columns));
  const lines: StyledLine[] = [];
  let row: StyledSpan[] = [];
  let used = 0;
  const flush = () => { lines.push({ spans: row }); row = []; used = 0; };
  for (const span of spans) {
    let text = "";
    const push = () => { if (text) row.push({ ...span, text }); text = ""; };
    const safe = sanitizeText(span.text).replace(/\t/g, "    ");
    const words = wordWrap ? [...wordSegmenter.segment(safe)].map((word) => word.segment) : [safe];
    for (const word of words) {
      const wordWidth = displayWidth(word);
      if (wordWrap && used && !/^\s+$/.test(word) && !word.includes("\n") && wordWidth <= width && used + wordWidth > width) { push(); flush(); }
      for (const glyph of graphemes(word)) {
        if (glyph.text === "\n") { push(); flush(); continue; }
        if (used && used + glyph.width > width) { push(); flush(); }
        text += glyph.width > width ? "�" : glyph.text;
        used += Math.min(width, glyph.width);
      }
    }
    push();
  }
  if (row.length || !lines.length) flush();
  return lines;
}

export function prefixLines(lines: readonly StyledLine[], first: string, rest = first): StyledLine[] {
  return lines.map((line, index) => ({ ...line, gutter: [
    { text: index ? rest : first, style: { fg: "quoteBar" } }, ...(line.gutter ?? []),
  ] }));
}
