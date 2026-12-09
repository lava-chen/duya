import type { SessionProjection, SessionRequestContext } from "@duya/plugin/session";
import { type SessionSummary } from "@duya/client";
import type { StyledLine } from "../../../engine/index.js";
import { ANSI, paint, truncateCols, visibleWidth, type AnsiPalette, type ThemeName } from "../../../theme.js";

export function renderHeaderLines(params: {
  projection: SessionProjection;
  /**
   * Whether the agent is processing a turn.
   *
   * Supplied by the caller from the agent's declared `activity`, so this
   * component never interprets an agent's turn-state entry kinds.
   */
  running: boolean;
  sessions: ReadonlyArray<SessionSummary>;
  rawMode: boolean;
  theme: ThemeName;
  cols: number;
  palette: AnsiPalette;
}): [string, string] {
  const { projection, running, sessions, rawMode, theme, cols, palette } = params;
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

const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export function renderSessionStatusLine(params: {
  cols: number;
  running: boolean;
  menuHint?: string;
  notice?: string | null;
  context?: SessionRequestContext;
  model?: string | null;
  effort: string;
}): StyledLine {
  const { cols, running, menuHint, notice, context, model, effort } = params;
  const value = context?.inputTokens;
  const total = context?.windowTokens;
  const percent = value !== undefined && total ? Math.round(value * 100 / total) : undefined;
  const used = value === undefined ? undefined : (context?.estimated ? "~" : "") + compactTokens.format(value);
  const compact = used === undefined ? "Ctx —" : percent === undefined ? `Ctx ${used}` : `Ctx ${context?.estimated ? "~" : ""}${percent}%`;
  const full = total && used !== undefined ? `Ctx ${used}/${compactTokens.format(total)} ${percent}%` : compact;
  const contextText = cols >= 55 ? full : compact;
  const contextColor = percent !== undefined && percent >= 95 ? "error" : percent !== undefined && percent >= 80 ? "warning" : "muted";

  const cancelHint = running && !menuHint ? "Esc to cancel" : "";
  const hint = [cancelHint, menuHint || notice || (!cancelHint ? "/ Commands" : "")].filter(Boolean).join("  ");
  const minimumHintWidth = menuHint ? Math.min(visibleWidth(menuHint), Math.floor(cols / 2)) : visibleWidth(cancelHint);
  const contextWidth = visibleWidth(contextText);
  const metadataWidth = Math.max(0, Math.min(Math.floor(cols * 0.5), cols - minimumHintWidth - contextWidth - 4));
  const effortLabel = `effort ${effort}`;
  const modelWidth = Math.max(0, metadataWidth - visibleWidth(effortLabel) - 3);
  const metadata = metadataWidth >= 8
    ? modelWidth >= 4 && model ? `${truncateCols(model, modelWidth)} · ${effortLabel}`
      : truncateCols(model || effortLabel, metadataWidth)
    : "";
  const rightWidth = contextWidth + (metadata ? 2 + visibleWidth(metadata) : 0);

  if (cols <= contextWidth + 1) return { spans: [{ text: truncateCols(cancelHint || menuHint || contextText, cols), style: { fg: "muted" } }] };
  const leftText = truncateCols(hint, Math.max(0, cols - rightWidth - 2));
  const gap = Math.max(0, cols - visibleWidth(leftText) - rightWidth);
  return { spans: [
    { text: leftText, style: { fg: "muted" } },
    { text: " ".repeat(gap) },
    { text: contextText, style: { fg: contextColor } },
    ...(metadata ? [{ text: "  " + metadata, style: { fg: "muted" } }] : []),
  ] };
}
