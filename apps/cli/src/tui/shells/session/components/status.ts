import { isSessionRunning, type SessionProjection } from "@duya/agent-coding/presentation";
import { type SessionSummary } from "@duya/client";
import { ANSI, paint, truncateCols, type AnsiPalette, type ThemeName } from "../../../theme.js";

export function renderHeaderLines(params: {
  projection: SessionProjection;
  sessions: ReadonlyArray<SessionSummary>;
  rawMode: boolean;
  theme: ThemeName;
  cols: number;
  palette: AnsiPalette;
}): [string, string] {
  const { projection, sessions, rawMode, theme, cols, palette } = params;
  const running = isSessionRunning(projection);
  const summary = sessions.find((s) => s.actorId === projection.actorId);
  const protoLabel = projection.protocol ?? "unknown (raw)";
  const modeTag = rawMode ? " [RAW]" : "";
  const statusText = running ? paint(palette.warning, "RUNNING") : projection.status;
  const ws = summary?.workspace ? ` ${summary.workspace}` : "";

  const plainHeader = `duya | ${projection.actorId.slice(0, 12)} | ${protoLabel}${modeTag} | ${running ? "RUNNING" : projection.status} | cp:${projection.cpSeq} | ${theme}${ws}`;
  const header =
    plainHeader.length <= cols
      ? `${paint(ANSI.bold + palette.text, "duya")} | ${projection.actorId.slice(0, 12)} | ${protoLabel}${modeTag} | ${statusText} | cp:${projection.cpSeq} | ${paint(palette.muted, theme)}${paint(palette.muted, ws)}`
      : truncateCols(plainHeader, cols);

  const sep = paint(palette.muted, "─".repeat(cols));
  return [header, sep];
}

export function renderFooterLine(params: {
  notice: string | null;
  cols: number;
  palette: AnsiPalette;
}): string {
  const { notice, cols, palette } = params;
  if (notice) {
    return paint(palette.warning, truncateCols(notice, cols));
  }
  const hints = "Esc:cancel  Ctrl+S:/sessions  Ctrl+O:/settings  /fork [cp]  /new  /raw  /quit";
  return paint(palette.muted, truncateCols(hints, cols));
}
