import { graphemes } from "../../../engine/text/grapheme.js";
import type { Tokens } from "marked";
import type { StyledLine, StyledSpan } from "../../../engine/text/style.js";
import { displayWidth, wrapSpans } from "../../../rendering/width.js";

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const textOf = (spans: readonly StyledSpan[]) => spans.map((span) => span.text).join("");

/** Allocate content widths, reserving padding and the complete table frame. */
export function tableWidths(natural: readonly number[], minimum: readonly number[], budget: number): number[] {
  const base = minimum.reduce((sum, value) => sum + value, 0) <= budget ? [...minimum] : natural.map(() => 1);
  if (budget < base.length) return [];
  const extra = Math.max(0, budget - base.reduce((sum, value) => sum + value, 0));
  const demand = natural.map((value, index) => Math.max(0, value - base[index]));
  const total = demand.reduce((sum, value) => sum + value, 0);
  const widths = base.map((value, index) => value + (total ? Math.min(demand[index], Math.floor(extra * demand[index] / total)) : 0));
  let remaining = Math.min(budget, natural.reduce((sum, value) => sum + value, 0)) - widths.reduce((sum, value) => sum + value, 0);
  while (remaining > 0) {
    let grew = false;
    for (let index = 0; index < widths.length && remaining > 0; index++) {
      if (widths[index] < natural[index]) { widths[index]++; remaining--; grew = true; }
    }
    if (!grew) break;
  }
  return widths;
}

export function renderTable(table: Tokens.Table, width: number, cell: (cell: Tokens.TableCell) => StyledSpan[]): StyledLine[] {
  if (!table.header.length) return [];
  const rows = [table.header, ...table.rows].map((row) => table.header.map((_, index) => cell(row[index] ?? { text: "", tokens: [], header: false, align: null })));
  const natural = table.header.map((_, col) => Math.max(1, ...rows.flatMap((row) => textOf(row[col]).split("\n").map(displayWidth))));
  const minimum = table.header.map((_, col) => Math.max(1, ...rows.flatMap((row) => [...segmenter.segment(textOf(row[col]))].filter((part) => part.isWordLike).map((part) => Math.min(30, displayWidth(part.segment))))));
  const widths = tableWidths(natural, minimum, width - (3 * table.header.length + 1));
  // Keep every header and value available even when no framed layout can fit.
  if (!widths.length || widths.some((size, col) => size < 2 && rows.some((row) => [...graphemes(textOf(row[col]))].some((glyph) => glyph.width > size)))) return wrapSpans([{ text: table.raw }], width);
  const border = (left: string, joint: string, right: string): StyledLine => ({ spans: [{ text: left + widths.map((n) => "─".repeat(n + 2)).join(joint) + right, style: { fg: "muted" } }] });
  const lines: StyledLine[] = [border("┌", "┬", "┐")];
  rows.forEach((row, rowIndex) => {
    const wrapped = row.map((spans, col) => wrapSpans(rowIndex ? spans : spans.map((span) => ({ ...span, style: { ...span.style, bold: true } })), widths[col]));
    const height = Math.max(...wrapped.map((cellLines) => cellLines.length));
    for (let y = 0; y < height; y++) {
      const spans: StyledSpan[] = [{ text: "│ ", style: { fg: "muted" } }];
      widths.forEach((size, col) => {
        if (col) spans.push({ text: " │ ", style: { fg: "muted" } });
        const content = wrapped[col][y]?.spans ?? [];
        const padding = Math.max(0, size - displayWidth(textOf(content)));
        const align = table.align[col];
        const left = align === "right" ? padding : align === "center" ? Math.floor(padding / 2) : 0;
        spans.push({ text: " ".repeat(left) }, ...content, { text: " ".repeat(padding - left) });
      });
      spans.push({ text: " │", style: { fg: "muted" } });
      lines.push({ spans });
    }
    if (rowIndex < rows.length - 1) lines.push(border("├", "┼", "┤"));
  });
  lines.push(border("└", "┴", "┘"));
  return lines;
}
