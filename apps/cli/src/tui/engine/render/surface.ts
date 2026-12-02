import { composeGrid, diffGrid, serializeCells, type Grid, type GridOverlay, type Hit } from "./grid.js";
import type { StyledLine, ThemeTokens } from "../text/style.js";

const sync = (text: string): string => text ? `\x1b[?2026h${text}\x1b[?2026l` : "";
const up = (rows: number): string => rows > 0 ? `\x1b[${rows}A` : "";
const down = (rows: number): string => rows > 0 ? `\x1b[${rows}B` : "";
const right = (cols: number): string => cols > 0 ? `\x1b[${cols}C` : "";
const empty: StyledLine = { spans: [] };

export interface SurfaceFrame {
  readonly color?: boolean;
  readonly hyperlinks?: boolean;
  readonly width: number;
  readonly height: number;
  readonly lines: readonly StyledLine[];
  readonly theme: ThemeTokens;
  readonly overlays?: readonly GridOverlay[];
}

export class InlineSurface {
  private frame?: Grid;
  private allocated = 0;
  private origin?: number;
  private dimensions?: { width: number; height: number };
  private queryPending = false;
  private queryDirty = false;
  private needsClear = false;

  constructor(private readonly write: (text: string) => void) {}

  start(): void {
    this.write("\r\n");
  }

  private reset(): void {
    this.frame = undefined;
    this.allocated = 0;
    this.origin = undefined;
  }

  render(frame: SurfaceFrame, committed: readonly StyledLine[] = []): void {
    const resized = this.dimensions?.width !== frame.width || this.dimensions?.height !== frame.height;
    this.dimensions = { width: frame.width, height: frame.height };
    const visible = frame.lines.slice(0, frame.height);
    let output = "";
    if (this.needsClear || (resized && this.allocated) || committed.length) {
      output += "\r\x1b[0J";
      this.needsClear = false;
      this.reset();
    }
    for (const line of committed) {
      const grid = composeGrid(frame.width, [line], frame.theme, [], frame.color, frame.hyperlinks);
      const cells = grid.cells[0];
      let end = cells.length;
      while (end > 0 && cells[end - 1].grapheme === " " && cells[end - 1].style === "\x1b[0m") end--;
      output += serializeCells(cells, 0, end) + "\r\n";
    }
    const grew = visible.length > this.allocated;
    if (grew) {
      const offset = Math.max(0, this.allocated - 1);
      const extra = visible.length - 1 - offset;
      if (extra > 0) {
        output += down(offset) + "\r\n".repeat(extra) + up(visible.length - 1);
        this.origin = undefined;
      }
      this.allocated = visible.length;
    }
    const lines = [...visible];
    while (lines.length < this.allocated) lines.push(empty);
    const back = composeGrid(frame.width, lines, frame.theme, frame.overlays, frame.color, frame.hyperlinks);
    let row = 0;
    for (const patch of diffGrid(this.frame, back)) {
      output += "\r" + down(patch.row - row) + right(patch.col) + patch.text;
      row = patch.row;
    }
    if (row || output) output += "\r" + up(row);
    this.frame = back;
    this.write(sync(output));
    if (this.origin === undefined) {
      if ((resized || committed.length || grew) && this.queryPending) this.queryDirty = true;
      this.queryCursor();
    }
  }

  private queryCursor(): void {
    if (this.queryPending) return;
    this.queryPending = true;
    this.write("\x1b[6n");
  }

  setCursor(row: number, col: number): void {
    if (!this.queryPending || col !== 0) return;
    this.queryPending = false;
    if (this.queryDirty) {
      this.queryDirty = false;
      if (this.frame) this.queryCursor();
    } else if (this.frame) this.origin = row;
  }

  hit(row: number, col: number): Hit | undefined {
    return this.origin === undefined ? undefined : this.frame?.hits[row - this.origin]?.[col];
  }

  invalidate(): void {
    this.needsClear = this.allocated > 0;
    this.reset();
    this.dimensions = undefined;
    if (this.queryPending) this.queryDirty = true;
  }

  close(): void {
    if (this.allocated || this.needsClear) this.write("\r\x1b[0J");
    this.needsClear = false;
    this.reset();
  }
}

export class AltOverlaySurface {
  private frame?: Grid;
  private active = false;

  constructor(private readonly write: (text: string) => void) {}

  render(frame: SurfaceFrame): void {
    const lines = Array.from({ length: frame.height }, (_, row) => frame.lines[row] ?? empty);
    const back = composeGrid(frame.width, lines, frame.theme, frame.overlays, frame.color, frame.hyperlinks);
    const resized = this.frame?.width !== frame.width || this.frame.cells.length !== frame.height;
    const entered = !this.active;
    this.active = true;
    const patches = diffGrid(resized ? undefined : this.frame, back);
    this.frame = back;
    this.write((entered ? "\x1b[?1049h" : "") + sync(patches.map(
      ({ row, col, text }) => `\x1b[${row + 1};${col + 1}H${text}`,
    ).join("")));
  }

  invalidate(): void { this.frame = undefined; }

  hit(row: number, col: number): Hit | undefined {
    return this.frame?.hits[row]?.[col];
  }

  close(): void {
    if (!this.active) return;
    this.write("\x1b[?1049l");
    this.active = false;
    this.frame = undefined;
  }
}
