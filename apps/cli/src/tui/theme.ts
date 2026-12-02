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

function isWideCodePoint(cp: number): boolean {
  if (cp < 0x1100) return false;
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function codePointWidth(cp: number): number {
  if (cp === 0 || (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0xfe00 && cp <= 0xfe0f)) {
    return 0;
  }
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

/** CJK-aware terminal cell width of plain text (without ANSI escapes). */
export function visibleWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += codePointWidth(cp);
  }
  return width;
}

/** Truncates plain text so its visible cell width does not exceed `maxCols`. */
export function truncateCols(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (visibleWidth(text) <= maxCols) return text;
  if (maxCols === 1) return "…";

  const limit = maxCols - 1;
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = codePointWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > limit) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** Wraps plain text across lines by visible cell width (CJK & surrogate-pair safe). */
export function wrapPlainText(text: string, maxCols: number): string[] {
  const width = Math.max(1, maxCols);
  const lines: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (rawLine.length === 0) {
      lines.push("");
      continue;
    }
    let cur = "";
    let curW = 0;
    for (const ch of rawLine) {
      const cw = codePointWidth(ch.codePointAt(0) ?? 0);
      if (curW + cw > width && cur.length > 0) {
        lines.push(cur);
        cur = ch === " " ? "" : ch;
        curW = ch === " " ? 0 : cw;
      } else {
        cur += ch;
        curW += cw;
      }
    }
    if (cur.length > 0 || lines.length === 0) {
      lines.push(cur);
    }
  }
  return lines;
}

export function compactJson(value: unknown, maxCols: number): string {
  const str = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return truncateCols(str.replace(/\s+/g, " "), maxCols);
}
