import type { TuiModelProfile } from "../controller.js";
import type { SessionProjection } from "@duya/plugin/session";
import type { SessionSummary } from "@duya/client";
import { renderComposerLine } from "../components/composer.js";
import { renderFooterLine, renderHeaderLines } from "../components/status.js";
import type { KeybindingDef } from "../../../keybindings.js";
import { ANSI, paint, themeFor, truncateCols, type ThemeName } from "../../../theme.js";

export function renderSettingsView(params: {
  projection: SessionProjection;
  /** Whether the agent is processing a turn, from its declared `activity`. */
  running: boolean;
  sessions: ReadonlyArray<SessionSummary>;
  keybindings: ReadonlyArray<KeybindingDef>;
  mouse?: boolean;
  hasMarketplace?: boolean;
  profiles: readonly TuiModelProfile[];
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
    `${ANSI.bold}Settings & Keybindings${ANSI.reset} ${paint(palette.muted, `(t: theme, r: raw, m: mouse${params.hasMarketplace ? ", p: marketplace" : ""}, Esc: close)`)}`,
    sep,
    `  Theme:      ${paint(palette.accent, params.theme)}`,
    `  Inspector:  ${paint(palette.accent, params.rawMode ? "raw" : "auto")}`,
    `  Mouse:      ${paint(palette.accent, params.mouse !== false ? "ON" : "OFF")}  ${paint(palette.muted, "(m: toggle)")}`,
    `  Models:     ${paint(palette.muted, params.profiles.map((p) => `${p.id} (${p.protocol}:${p.upstreamModel})`).join(", ") || "default")}`,
    "",
    `  ${ANSI.bold}Keybindings${ANSI.reset}`,
  ];

  for (const kb of params.keybindings) {
    bodyLines.push(
      `    ${paint(palette.accent, kb.chord.padEnd(10))} ${paint(palette.text, truncateCols(kb.description, Math.max(16, cols - 18)))}`,
    );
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
