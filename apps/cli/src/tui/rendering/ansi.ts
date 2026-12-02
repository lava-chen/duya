import { safeHref, sanitizeText, styleSequence, type StyledLine, type ThemeTokens } from "../engine/index.js";

export interface AnsiOptions { theme: ThemeTokens; color?: boolean; hyperlinks?: boolean; decorations?: boolean }

/** The print serializer accepts semantic text only; control codes originate here. */
export function serializeLines(lines: readonly StyledLine[], options: AnsiOptions): string[] {
  return lines.map((line) => {
    let output = "";
    for (const span of [...(options.decorations === false ? [] : line.gutter ?? []), ...line.spans]) {
      const href = span.href && safeHref(span.href);
      if (options.color !== false) output += styleSequence({ bg: line.bg, ...span.style }, options.theme);
      if (href && options.hyperlinks) output += `\x1b]8;;${href}\x1b\\`;
      output += sanitizeText(span.text).replace(/\n/g, " ");
      if (href && options.hyperlinks) output += "\x1b]8;;\x1b\\";
      else if (href) output += ` (${href})`;
    }
    return output + (options.color === false ? "" : "\x1b[0m");
  });
}
