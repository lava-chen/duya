import type { Style, StyledLine, StyledSpan, ThemeTokens } from "../engine/index.js";

/** Translate existing timeline formatters while the CLI migrates to semantic spans. */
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
