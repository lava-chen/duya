import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safeHref, sanitizeText } from "../engine/text/sanitize.js";

export type LinkTarget =
  | { kind: "web"; href: string }
  | { kind: "file"; href: string; path: string; line?: number; column?: number };
export interface LinkContext { cwd?: string; home?: string; hyperlinks?: boolean }

export function resolveLink(value: string, context: LinkContext = {}): LinkTarget | undefined {
  if (!value || value.length > 8192 || sanitizeText(value) !== value) return undefined;
  const web = /^(https?:|mailto:)/i.test(value) ? safeHref(value) : undefined;
  if (/^(https?:|mailto:)/i.test(value) && !web) return undefined;
  if (/^(javascript|vbscript|data|command|ftp|ssh|telnet|vscode|codex):/i.test(value)) return undefined;
  if (web) {
    try {
      const url = new URL(web);
      if (url.username || url.password || (url.protocol !== "mailto:" && !url.hostname)) return undefined;
      return { kind: "web", href: url.href };
    } catch { return undefined; }
  }
  if (value.startsWith("#") || value.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(value) && !value.startsWith("file:") && !/:\d+(?::\d+)?$/.test(value) && !/^[a-z]:[\\/]/i.test(value)) return undefined;
  let path = value;
  let line: number | undefined, column: number | undefined;
  const position = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?(?:-L?\d+)?)$/.exec(path);
  if (position) {
    line = Number(position[1] ?? position[3]); column = position[2] || position[4] ? Number(position[2] ?? position[4]) : undefined;
    if (!Number.isSafeInteger(line) || line < 1 || column !== undefined && (!Number.isSafeInteger(column) || column < 1)) return undefined;
    path = path.slice(0, position.index);
  }
  try {
    if (path.startsWith("file:")) path = fileURLToPath(path);
    else path = decodeURIComponent(path);
    if (sanitizeText(path) !== path || !path) return undefined;
    if (path.startsWith("~/")) {
      if (!context.home) return undefined;
      path = resolve(context.home, path.slice(2));
    }
    if (!isAbsolute(path)) {
      if (!context.cwd) return undefined;
      path = resolve(context.cwd, path);
    }
    path = resolve(path);
    const href = pathToFileURL(path).href + (line ? `#L${line}${column ? `C${column}` : ""}` : "");
    return { kind: "file", href, path, line, column };
  } catch { return undefined; }
}

export function isLinkTarget(value: unknown): value is LinkTarget {
  if (!value || typeof value !== "object") return false;
  const target = value as Partial<LinkTarget>;
  if (typeof target.href !== "string") return false;
  const resolved = resolveLink(target.href);
  return Boolean(resolved && resolved.kind === target.kind && (resolved.kind !== "file" || 'path' in target && target.path === resolved.path && ('line' in target ? target.line : undefined) === resolved.line && ('column' in target ? target.column : undefined) === resolved.column));
}
