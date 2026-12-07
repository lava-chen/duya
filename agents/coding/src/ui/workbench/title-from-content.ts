export function titleFromUserContent(content: readonly unknown[]): string | undefined {
  for (const part of content) {
    if (!part || typeof part !== "object" || !("type" in part) || part.type !== "text"
      || !("text" in part) || typeof part.text !== "string") continue;
    const line = part.text.trim().split(/[\r\n]/, 1)[0]
      ?.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
    if (!line) continue;
    const chars = Array.from(line);
    return chars.length > 96 ? chars.slice(0, 95).join("") + "…" : line;
  }
}
