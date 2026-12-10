import type { TuiModelOption } from "../../../runtime/model-service.js";
import type { SessionProjection } from "@duya/plugin/session";
import type { SessionSummary } from "@duya/client";
import { renderFooterLine, renderHeaderLines } from "../components/status.js";
import { ANSI, paint, themeFor, truncateCols, type ThemeName } from "../../../theme.js";

export function renderModelsView(params: {
  projection: SessionProjection;
  /** Whether the agent is processing a turn, from its declared `activity`. */
  running: boolean;
  sessions: ReadonlyArray<SessionSummary>;
  models: ReadonlyArray<TuiModelOption>;
  modelServiceBadges?: ReadonlyMap<string, string>;
  selectedModelIdx: number;
  activeProfile: string;
  filter: string;
  scope?: "ready" | "all";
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

  const scope = params.scope ?? "ready";
  const bodyLines: string[] = [
    `${ANSI.bold}Switch model${ANSI.reset}  ${paint(palette.muted, truncateCols("↑↓ Select · Enter Switch · Esc Back", Math.max(12, cols - 15)))}`,
    `  Search: ${params.filter ? truncateCols(params.filter, cols - 13) : paint(palette.muted, "Type a model name…")}`,
    sep,
  ];

  const bodyHeight = Math.max(3, rows - 5);
  const listCapacity = Math.max(1, bodyHeight - 3);

  if (params.models.length === 0) {
    const emptyMsg = params.filter || scope === "all" ? "No matching models." : "No available models. Use /login to connect a provider.";
    bodyLines.push(`  ${paint(palette.muted, emptyMsg)}`);
  } else {
    const selected = Math.max(0, Math.min(params.models.length - 1, params.selectedModelIdx));
    const start = Math.max(
      0,
      Math.min(params.models.length - listCapacity, selected - Math.floor(listCapacity / 2)),
    );
    const slice = params.models.slice(start, start + listCapacity);

    slice.forEach((m, offset) => {
      const idx = start + offset;
      const isSelected = idx === selected;
      const isCurrent = m.profileId !== undefined && m.profileId === params.activeProfile;
      const prefix = isSelected ? paint(palette.accent, ">") : " ";
      const curTag = isCurrent ? paint(palette.success, "*") : " ";
      const status = m.profileId ? params.modelServiceBadges?.get(m.profileId) : undefined;
      const row = truncateCols(
        `${m.displayName ?? m.modelId} · ${m.providerId}${m.profileId && !m.catalogSelection && m.profileId !== m.modelId ? ` · ${m.profileId}` : ""}${m.profileIssue ? " (unavailable)" : status ? ` (${status})` : ""}${isCurrent ? " · current" : ""}`,
        Math.max(16, cols - 4),
      );
      bodyLines.push(
        isSelected ? `${prefix}${curTag} ${ANSI.inverse}${row}${ANSI.reset}` : `${prefix}${curTag} ${row}`,
      );
    });
  }

  const visibleBody = bodyLines.slice(0, bodyHeight);
  while (visibleBody.length < bodyHeight) visibleBody.push("");

  const footerLine = renderFooterLine({ notice: params.notice, cols, palette });

  return [header, sep, ...visibleBody, sep, footerLine].join("\n");
}
