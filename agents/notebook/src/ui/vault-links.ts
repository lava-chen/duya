export type NotebookLink =
  | { readonly type: "external"; readonly url: string }
  | { readonly type: "note"; readonly path: string; readonly heading?: string };

export function headingKey(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s+/g, "-");
}

export function resolveNotebookLink(href: string, currentPath: string): NotebookLink | undefined {
  const raw = href.trim();
  if (!raw || raw.length > 4096 || /[\p{Cc}\p{Cf}\\]/u.test(raw)) return;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (!url.username && !url.password) return { type: "external", url: url.href };
    } catch { /* Treat invalid URLs as text. */ }
    return;
  }
  if (raw.startsWith("/") || /^[\w+.-]+:/.test(raw)) return;
  const hash = raw.indexOf("#");
  const file = hash < 0 ? raw : raw.slice(0, hash);
  let heading: string | undefined;
  try {
    if (hash >= 0) heading = headingKey(decodeURIComponent(raw.slice(hash + 1))) || undefined;
    if (!file) return currentPath && heading ? { type: "note", path: currentPath, heading } : undefined;
    const decoded = decodeURIComponent(file);
    if (!/\.md$/i.test(decoded) || /[\p{Cc}\p{Cf}\\:?]/u.test(decoded) || decoded.startsWith("/")) return;
    const parts = currentPath.split("/").slice(0, -1);
    for (const part of decoded.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) return;
        parts.pop();
      } else {
        if (part.startsWith(".")) return;
        parts.push(part);
      }
    }
    return { type: "note", path: parts.join("/"), ...(heading && { heading }) };
  } catch { return undefined; }
}
