/** Remove untrusted terminal instructions while preserving Markdown whitespace. */
export function sanitizeText(text: string): string {
  return text
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b[P^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?/g, "")
    .replace(/\x1b[ -/]*[@-~]?/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function safeHref(value: string): string | undefined {
  if (!value || value.length > 8192 || sanitizeText(value) !== value || /\s/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    if (url.protocol === "file:") {
      if (url.hostname && url.hostname !== "localhost") return undefined;
      if (sanitizeText(decodeURIComponent(url.pathname)) !== decodeURIComponent(url.pathname)) return undefined;
    } else if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:") return undefined;
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.hostname) return undefined;
    return url.href;
  } catch { return undefined; }
}
