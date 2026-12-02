import { graphemes, printable, wrapText } from "./engine/index.js";

export type ThemeName = "dark" | "light";

export type ThemeToken =
  | "text"
  | "muted"
  | "accent"
  | "success"
  | "error"
  | "warning"
  | "user"
  | "thinking"
  | "diffAdd"
  | "diffDel"
  | "diffAddBg"
  | "diffDelBg"
  | "promptBg"
  | "composerBg";

export type AnsiPalette = Readonly<Record<ThemeToken, string>>;

const fg256 = (n: number): string => `\x1b[38;5;${n}m`;
const bg256 = (n: number): string => `\x1b[48;5;${n}m`;

export const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  inverse: "\x1b[7m",
};

/** Dark terminal 256-color palette (preserved from Duya's original TUI). */
export const DARK_PALETTE: AnsiPalette = {
  text: fg256(254),
  muted: fg256(244),
  accent: "\x1b[36m",
  success: "\x1b[92m",
  error: "\x1b[91m",
  warning: "\x1b[33m",
  user: "\x1b[92m",
  thinking: "\x1b[35m",
  diffAdd: "\x1b[92m",
  diffDel: "\x1b[31m",
  diffAddBg: bg256(22),
  diffDelBg: bg256(52),
  promptBg: bg256(238),
  composerBg: bg256(236),
};

/** Light terminal 256-color palette for high contrast on white backgrounds. */
export const LIGHT_PALETTE: AnsiPalette = {
  text: fg256(238),
  muted: fg256(243),
  accent: fg256(30),
  success: fg256(28),
  error: fg256(160),
  warning: fg256(172),
  user: fg256(28),
  thinking: fg256(128),
  diffAdd: fg256(28),
  diffDel: fg256(160),
  diffAddBg: bg256(194),
  diffDelBg: bg256(224),
  promptBg: bg256(254),
  composerBg: bg256(255),
};

const PALETTES: Readonly<Record<ThemeName, AnsiPalette>> = {
  dark: DARK_PALETTE,
  light: LIGHT_PALETTE,
};

export function themeFor(name: ThemeName): { readonly name: ThemeName; readonly palette: AnsiPalette } {
  return { name, palette: PALETTES[name] };
}

/** Resolves theme from `DUYA_TUI_THEME` or `COLORFGBG` heuristic, defaulting to `"dark"`. */
export function resolveThemeName(env: NodeJS.ProcessEnv = process.env): ThemeName {
  const explicit = env["DUYA_TUI_THEME"];
  if (explicit === "light" || explicit === "dark") return explicit;

  const colorfgbg = env["COLORFGBG"];
  if (typeof colorfgbg === "string") {
    const parts = colorfgbg.split(";");
    const bg = Number.parseInt(parts[parts.length - 1] ?? "", 10);
    if (Number.isInteger(bg)) return bg >= 0 && bg <= 6 ? "dark" : "light";
  }
  return "dark";
}

export function paint(ansiPrefix: string, text: string): string {
  return `${ansiPrefix}${text}${ANSI.reset}`;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export function visibleWidth(text: string): number {
  let width = 0;
  for (const glyph of graphemes(printable(text))) width += glyph.width;
  return width;
}

export function truncateCols(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  const safe = printable(text);
  let cols = 0;
  let ellipsis = 0;
  for (const glyph of graphemes(safe)) {
    cols += glyph.width;
    if (cols > maxCols) return safe.slice(0, ellipsis) + "…";
    if (cols < maxCols) ellipsis = glyph.index + glyph.text.length;
  }
  return safe;
}

export const wrapPlainText = wrapText;

export function compactJson(value: unknown, maxCols: number): string {
  const str = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return truncateCols(str.replace(/\s+/g, " "), maxCols);
}
