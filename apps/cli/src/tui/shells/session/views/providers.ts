import type { AuthAccountMeta, ProviderDefinition } from "@duya/ai";
import type { SessionProjection } from "@duya/plugin/session";
import type { SessionSummary } from "@duya/client";
import { renderComposerLine } from "../components/composer.js";
import { renderFooterLine, renderHeaderLines } from "../components/status.js";
import { ANSI, paint, themeFor, truncateCols, type ThemeName } from "../../../theme.js";

export function renderProvidersView(params: {
  projection: SessionProjection;
  /** Whether the agent is processing a turn, from its declared `activity`. */
  running: boolean;
  sessions: ReadonlyArray<SessionSummary>;
  providers: ReadonlyArray<ProviderDefinition>;
  accounts: ReadonlyArray<AuthAccountMeta>;
  selectedProviderIdx: number;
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
    `${ANSI.bold}Providers & Auth (${params.providers.length})${ANSI.reset} ${paint(palette.muted, "(Up/Down: move, Enter: OAuth login, d: logout, Esc: close)")}`,
    sep,
  ];

  const accountByProvider = new Map<string, AuthAccountMeta>();
  for (const acc of params.accounts) {
    if (!accountByProvider.has(acc.providerId)) {
      accountByProvider.set(acc.providerId, acc);
    }
  }

  const bodyHeight = Math.max(3, rows - 5);
  const listCapacity = Math.max(1, bodyHeight - 2);

  if (params.providers.length === 0) {
    bodyLines.push(`  ${paint(palette.muted, "(no providers configured)")}`);
  } else {
    const selected = Math.max(0, Math.min(params.providers.length - 1, params.selectedProviderIdx));
    const start = Math.max(
      0,
      Math.min(params.providers.length - listCapacity, selected - Math.floor(listCapacity / 2)),
    );
    const slice = params.providers.slice(start, start + listCapacity);

    slice.forEach((p, offset) => {
      const idx = start + offset;
      const isSelected = idx === selected;
      const account = accountByProvider.get(p.id);
      const prefix = isSelected ? paint(palette.accent, ">") : " ";
      const authTag = account ? paint(palette.success, "*") : " ";
      const methods = p.oauth ? "oauth|api-key" : "api-key";
      const status = account ? `${account.authType}:${account.status}` : "not-logged-in";
      const row = truncateCols(
        `${p.id.padEnd(28)} ${methods.padEnd(14)} [${status}]`,
        Math.max(16, cols - 4),
      );
      bodyLines.push(
        isSelected ? `${prefix}${authTag} ${ANSI.inverse}${row}${ANSI.reset}` : `${prefix}${authTag} ${row}`,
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
