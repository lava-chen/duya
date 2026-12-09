import type { SessionProjection } from "@duya/plugin/session";
import { type SessionSummary } from "@duya/client";
import { renderApprovalLines } from "../components/approval.js";
import { renderComposerLine } from "../components/composer.js";
import { renderFooterLine, renderHeaderLines } from "../components/status.js";
import { renderTimelineLines } from "../components/timeline.js";
import { themeFor, type ThemeName } from "../../../theme.js";

export function renderSessionView(params: {
  projection: SessionProjection;
  /**
   * Whether the agent is processing a turn, from the agent's declared
   * `activity` rather than the host interpreting its turn-state entries.
   */
  running: boolean;
  sessions: ReadonlyArray<SessionSummary>;
  input: string;
  scrollOffset: number;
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

  const trapLines = renderApprovalLines(params.projection.pendingTraps, cols, palette);
  const composerLine = renderComposerLine({
    input: params.input,
    running: params.running,
    cols,
    palette,
  });
  const footerLine = renderFooterLine({ notice: params.notice, cols, palette });

  const reservedRows = 2 + trapLines.length + 1 + 2;
  const bodyHeight = Math.max(3, rows - reservedRows);

  const bodyLines = renderTimelineLines({
    projection: params.projection,
    rawMode: params.rawMode,
    cols,
    palette,
  });

  const maxOffset = Math.max(0, bodyLines.length - bodyHeight);
  const clampedOffset = Math.min(Math.max(0, params.scrollOffset), maxOffset);
  const endIdx = bodyLines.length - clampedOffset;
  const startIdx = Math.max(0, endIdx - bodyHeight);
  const visibleBody = bodyLines.slice(startIdx, endIdx);
  while (visibleBody.length < bodyHeight) {
    visibleBody.push("");
  }

  return [
    header,
    sep,
    ...visibleBody,
    ...trapLines,
    sep,
    composerLine,
    footerLine,
  ].join("\n");
}
