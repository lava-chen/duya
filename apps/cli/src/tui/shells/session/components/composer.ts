import { ANSI, paint, truncateCols, visibleWidth, type AnsiPalette } from "../../../theme.js";

export function renderComposerLine(params: {
  input: string;
  running: boolean;
  cols: number;
  palette: AnsiPalette;
}): string {
  const { input, running, cols, palette } = params;
  const label = running ? "STEER > " : "DUYA  > ";
  const prefix = running
    ? paint(palette.warning + ANSI.bold, label)
    : paint(palette.accent + ANSI.bold, label);
  const avail = Math.max(8, cols - visibleWidth(label) - 2);
  const shown = truncateCols(input, avail);
  const body = paint(palette.composerBg + palette.text, shown);
  return `${prefix}${body}${ANSI.inverse} ${ANSI.reset}`;
}
