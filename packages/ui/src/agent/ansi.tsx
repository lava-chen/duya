import React from "react";

const sgr = /\x1b\[([\d;]*)m/g;
const otherEscapes = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[^\r\n]?/g;
type Span = { text: string; bold: boolean; tone?: number };

function parseAnsi(source: string): Span[] {
  const spans: Span[] = [];
  let cursor = 0;
  let tone: number | undefined;
  let bold = false;
  const append = (part: string) => {
    const text = part.replace(otherEscapes, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
    if (text) spans.push({ text, tone, bold });
  };
  for (const match of source.matchAll(sgr)) {
    append(source.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const codes = match[1].split(";").map(Number);
    for (let index = 0; index < codes.length; index++) {
      const n = codes[index];
      if (n === 0) { bold = false; tone = undefined; }
      else if (n === 1) bold = true;
      else if (n === 22) bold = false;
      else if (n === 39) tone = undefined;
      else if (n === 38 || n === 48 || n === 58) index += codes[index + 1] === 2 ? 4 : codes[index + 1] === 5 ? 2 : 0;
      else if (n >= 30 && n <= 37) tone = n - 30;
      else if (n >= 90 && n <= 97) tone = n - 90 + 8;
    }
  }
  append(source.slice(cursor));
  return spans;
}

/** Read-only terminal output; ignores non-style escapes and never inserts HTML. */
export function AnsiOutput({ text, label }: { text: string; label?: string }) {
  return <pre className="duya-agent-code" aria-label={label}>
    {parseAnsi(text).map((span, index) => <span key={index} data-ansi-tone={span.tone} data-ansi-bold={span.bold || undefined}>{span.text}</span>)}
  </pre>;
}
