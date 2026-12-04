export type ColorToken = string;
export type RgbColor = readonly [number, number, number];

export interface Style {
  readonly fg?: ColorToken | RgbColor;
  readonly bg?: ColorToken | RgbColor;
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly italic?: boolean;
  readonly strikethrough?: boolean;
  readonly underline?: boolean;
  readonly inverse?: boolean;
}

export interface HitMeta {
  readonly id: string;
  readonly cursor?: "default" | "pointer" | "text";
  readonly data?: unknown;
}

export interface StyledSpan {
  readonly href?: string;
  readonly text: string;
  readonly style?: Style;
  readonly hit?: HitMeta;
}

export interface StyledLine {
  readonly gutter?: readonly StyledSpan[];
  readonly blockId?: string;
  readonly spans: readonly StyledSpan[];
  readonly bg?: ColorToken | RgbColor;
  readonly hit?: HitMeta;
}

export type ThemeTokens = Readonly<Record<ColorToken, number | RgbColor>>;

export const shellColors: ThemeTokens = Object.fromEntries(
  Array.from({ length: 256 }, (_, i) => [String(i), i]),
);

function applyStyle(previous: Style, sgr: string): Style {
  const codes = sgr.split(";").map(Number);
  let style = previous;
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === 0) style = {};
    else if (code === 1) style = { ...style, bold: true };
    else if (code === 2) style = { ...style, dim: true };
    else if (code === 7) style = { ...style, inverse: true };
    else if ((code === 38 || code === 48) && codes[i + 1] === 5) {
      style = { ...style, [code === 38 ? "fg" : "bg"]: String(codes[i + 2]) };
      i += 2;
    } else if (code >= 30 && code <= 37) style = { ...style, fg: String(code - 30) };
    else if (code >= 90 && code <= 97) style = { ...style, fg: String(code - 82) };
  }
  return style;
}

/** Translate ANSI-formatted lines into semantic `StyledLine[]`. */
export function legacyLines(lines: readonly string[]): StyledLine[] {
  return lines.map((line) => {
    const spans: StyledSpan[] = [];
    let style: Style = {};
    let offset = 0;
    for (const match of line.matchAll(/\x1b\[([\d;]*)m/g)) {
      if (match.index > offset) spans.push({ text: line.slice(offset, match.index), style });
      style = applyStyle(style, match[1]);
      offset = match.index + match[0].length;
    }
    if (offset < line.length) spans.push({ text: line.slice(offset), style });
    return { spans };
  });
}

export function prefixLines(lines: readonly StyledLine[], first: string, rest = first): StyledLine[] {
  return lines.map((line, index) => ({ ...line, gutter: [
    { text: index ? rest : first, style: { fg: "quoteBar" } }, ...(line.gutter ?? []),
  ] }));
}
