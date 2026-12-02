import { safeHref } from "../text/sanitize.js";
import { graphemes, printable } from "../text/grapheme.js";
import { styleSequence, type HitMeta, type StyledLine, type ThemeTokens } from "../text/style.js";

export interface Cell {
  readonly grapheme: string;
  readonly width: 0 | 1 | 2;
  readonly style: string;
  readonly href?: string;
}

export interface Hit {
  readonly meta: HitMeta;
  readonly localCol: number;
  readonly localRow: number;
}

export interface Grid {
  readonly width: number;
  readonly cells: readonly (readonly Cell[])[];
  readonly hits: readonly (readonly (Hit | undefined)[])[];
}

const blank: Cell = { grapheme: " ", width: 1, style: "\x1b[0m" };

function drawLine(cells: Cell[], hits: (Hit | undefined)[], line: StyledLine, col: number, limit: number, row: number, theme: ThemeTokens, color = true, hyperlinks = false): void {
  const left = col;
  const bg = line.bg === undefined || !color ? blank : { ...blank, style: styleSequence({ bg: line.bg }, theme) };
  for (let i = left; i < limit; i++) {
    cells[i] = bg;
    hits[i] = line.hit && { meta: line.hit, localCol: i - left, localRow: row };
  }
  for (const span of [...(line.gutter ?? []), ...line.spans]) {
    const style = color ? styleSequence({ bg: line.bg, ...span.style }, theme) : "\x1b[0m";
    const href = hyperlinks && span.href ? safeHref(span.href) : undefined;
    const start = col;
    for (const glyph of graphemes(printable(span.text))) {
      if (glyph.width === 0) continue;
      if (col + glyph.width > limit) return;
      const width = glyph.width as 1 | 2;
      cells[col] = { grapheme: glyph.text, width, style, href };
      if (width === 2) cells[col + 1] = { grapheme: "", width: 0, style, href };
      if (span.hit) {
        for (let i = 0; i < width; i++) {
          hits[col + i] = { meta: span.hit, localCol: col + i - start, localRow: row };
        }
      }
      col += width;
    }
  }
}

export interface GridOverlay {
  readonly col: number;
  readonly row: number;
  readonly width: number;
  readonly lines: readonly StyledLine[];
}

export function composeGrid(width: number, lines: readonly StyledLine[], theme: ThemeTokens, overlays: readonly GridOverlay[] = [], color = true, hyperlinks = false): Grid {
  const cells = lines.map(() => Array<Cell>(width).fill(blank));
  const hits = lines.map(() => Array<Hit | undefined>(width).fill(undefined));
  lines.forEach((line, row) => drawLine(cells[row], hits[row], line, 0, width, row, theme, color, hyperlinks));
  for (const overlay of overlays) {
    const left = Math.max(0, overlay.col);
    const right = Math.min(width, overlay.col + overlay.width);
    if (left >= right) continue;
    overlay.lines.forEach((line, row) => {
      const y = overlay.row + row;
      if (y < 0 || y >= lines.length) return;
      // Cover both halves of any wide glyph cut by an overlay edge.
      if (cells[y][left].width === 0) {
        cells[y][left - 1] = blank;
        hits[y][left - 1] = undefined;
      }
      if (right < width && cells[y][right].width === 0) {
        cells[y][right] = blank;
        hits[y][right] = undefined;
      }
      drawLine(cells[y], hits[y], line, left, right, row, theme, color, hyperlinks);
    });
  }
  return { width, cells, hits };
}

function same(a: Cell | undefined, b: Cell | undefined): boolean {
  return a?.grapheme === b?.grapheme && a?.style === b?.style && a?.width === b?.width && a?.href === b?.href;
}

export function serializeCells(cells: readonly Cell[], start = 0, end = cells.length): string {
  let output = "";
  let style = "";
  let href: string | undefined;
  let rawHref: string | undefined;
  let nextHref: string | undefined;
  for (let col = start; col < end; col++) {
    const cell = cells[col];
    if (cell.width === 0) continue;
    if (cell.href !== rawHref) { rawHref = cell.href; nextHref = rawHref && safeHref(rawHref); }
    if (nextHref !== href) {
      if (href) output += "\x1b]8;;\x1b\\";
      href = nextHref;
      if (href) output += `\x1b]8;;${href}\x1b\\`;
    }
    if (cell.style !== style) {
      style = cell.style;
      output += style;
    }
    output += cell.grapheme;
  }
  if (href) output += "\x1b]8;;\x1b\\";
  return output && output + "\x1b[0m";
}

export interface GridPatch {
  readonly row: number;
  readonly col: number;
  readonly text: string;
}

export function diffGrid(front: Grid | undefined, back: Grid): GridPatch[] {
  const patches: GridPatch[] = [];
  back.cells.forEach((cells, row) => {
    const previous = front?.cells[row];
    const dirty = cells.map((cell, col) => !same(previous?.[col], cell));
    for (let col = 0; col < cells.length; col++) {
      if (!dirty[col]) continue;
      if ((cells[col].width === 0 || previous?.[col]?.width === 0) && col > 0) dirty[col - 1] = true;
      if ((cells[col].width === 2 || previous?.[col]?.width === 2) && col + 1 < cells.length) dirty[col + 1] = true;
    }
    for (let col = 0; col < cells.length;) {
      if (!dirty[col]) {
        col++;
        continue;
      }
      const start = col;
      while (dirty[col]) col++;
      patches.push({ row, col: start, text: serializeCells(cells, start, col) });
    }
  });
  return patches;
}
