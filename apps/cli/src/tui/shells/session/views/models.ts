import type { TuiModelOption } from "../../../runtime/model-service.js";
import type { SessionProjection } from "@duya/agent-coding/presentation";
import type { SessionSummary } from "@duya/client";
import { renderComposerLine } from "../components/composer.js";
import { renderFooterLine, renderHeaderLines } from "../components/status.js";
import { ANSI, paint, themeFor, truncateCols, type ThemeName } from "../../../theme.js";

function formatWindow(tokens?: number): string {
  if (!tokens || tokens <= 0) return "-";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}k`;
}

function formatPrice(spec: TuiModelOption): string {
  const p = spec.pricing;
  if (!p) return "unknown";
  const inUsd = (p.inputMicrosUsdPerMTok / 1_000_000).toFixed(2).replace(/\.00$/, "");
  const outUsd = (p.outputMicrosUsdPerMTok / 1_000_000).toFixed(2).replace(/\.00$/, "");
  return `$${inUsd}/$${outUsd}`;
}

export function renderModelsView(params: {
  projection: SessionProjection;
  sessions: ReadonlyArray<SessionSummary>;
  models: ReadonlyArray<TuiModelOption>;
  modelServiceBadges?: ReadonlyMap<string, string>;
  selectedModelIdx: number;
  activeProfile: string;
  filter: string;
  scope?: "ready" | "all";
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
    sessions: params.sessions,
    rawMode: params.rawMode,
    theme: params.theme,
    cols,
    palette,
  });

  const scope = params.scope ?? "ready";
  const filterTag = params.filter ? ` [filter: ${params.filter}]` : "";
  const bodyLines: string[] = [
    `${ANSI.bold}Models (${params.models.length}) [${scope}]${filterTag}${ANSI.reset} ${paint(palette.muted, "(Up/Down: move, Enter: select, f: ready/all, r: refresh, Esc: close)")}`,
    sep,
  ];

  const bodyHeight = Math.max(3, rows - 5);
  const listCapacity = Math.max(1, bodyHeight - 2);

  if (params.models.length === 0) {
    const emptyMsg =
      scope === "ready"
        ? "(no ready providers — run /login, or press 'f' / /model all to browse all)"
        : "(no models matched)";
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
      const key = `${m.providerId}:${m.modelId}`;
      const isCurrent = m.profileId !== undefined && m.profileId === params.activeProfile;
      const prefix = isSelected ? paint(palette.accent, ">") : " ";
      const curTag = isCurrent ? paint(palette.success, "*") : " ";
      const win = formatWindow(m.capabilities?.contextWindow);
      const price = formatPrice(m);
      const status = m.profileId ? params.modelServiceBadges?.get(m.profileId) : undefined;
      const row = truncateCols(
        `${m.profileId && !m.catalogSelection ? `${m.profileId}${status ? ` [${status}]` : ""} · ` : ""}${key}  ctx:${win}  ${price}  [${m.profileIssue ? "unavailable" : m.profileId && !m.catalogSelection ? "saved" : "ready"}]`,
        Math.max(16, cols - 4),
      );
      bodyLines.push(
        isSelected ? `${prefix}${curTag} ${ANSI.inverse}${row}${ANSI.reset}` : `${prefix}${curTag} ${row}`,
      );
    });
  }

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
