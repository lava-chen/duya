import type { SessionProjection } from "@duya/plugin/session";
import type { SessionSummary } from "@duya/client";
import { renderComposerLine } from "../components/composer.js";
import { renderFooterLine, renderHeaderLines } from "../components/status.js";
import { ANSI, paint, themeFor, truncateCols, type ThemeName } from "../../../theme.js";

export function renderSessionsView(params: {
  projection: SessionProjection;
  /** Whether the agent is processing a turn, from its declared `activity`. */
  running: boolean;
  sessions: ReadonlyArray<SessionSummary>;
  selectedSessionIdx: number;
  input: string;
  rawMode: boolean;
  theme: ThemeName;
  notice: string | null;
  cols: number;
  rows: number;
}): string {
  const cols = Math.max(40, params.cols);
  const rows = Math.max(10, params.rows);
  const { palette } = themeFor(params.theme);

  const [header, sep] = renderHeaderLines({
    projection: params.projection,
    running: params.running,
    sessions: params.sessions,
    rawMode: params.rawMode,
    theme: params.theme,
    cols,
    palette,
  });

  const bodyLines: string[] = [
    `${ANSI.bold}Sessions${ANSI.reset} ${paint(palette.muted, "(Up/Down: select, Enter: switch, n: new, Esc: close)")}`,
    sep,
  ];

  if (params.sessions.length === 0) {
    bodyLines.push(`  ${paint(palette.muted, "(no sessions found)")}`);
  } else {
    params.sessions.forEach((s, idx) => {
      const selected = idx === params.selectedSessionIdx;
      const isCurrent = s.actorId === params.projection.actorId;
      const prefix = selected ? paint(palette.accent, ">") : " ";
      const curTag = isCurrent ? paint(palette.success, "*") : " ";
      const forkTag = s.forkedFromActorId ? ` fork:${s.forkedFromActorId.slice(0, 8)}` : "";
      const ws = s.workspace ? ` ${s.workspace}` : "";
      const row = truncateCols(
        `${s.actorId.slice(0, 12)}  ${s.status.padEnd(10)} cp:${s.cpSeq}  ${s.protocol ?? "raw"}${forkTag}${ws}`,
        Math.max(16, cols - 4),
      );
      bodyLines.push(selected ? `${prefix}${curTag} ${ANSI.inverse}${row}${ANSI.reset}` : `${prefix}${curTag} ${row}`);
    });
  }

  const bodyHeight = Math.max(3, rows - 5);
  const visibleBody = bodyLines.slice(0, bodyHeight);
  while (visibleBody.length < bodyHeight) visibleBody.push("");

  const composerLine = renderComposerLine({
    input: params.input,
    running: false,
    cols,
    palette,
  });
  const footerLine = renderFooterLine({ notice: params.notice, cols, palette });

  return [header, sep, ...visibleBody, sep, composerLine, footerLine].join("\n");
}
