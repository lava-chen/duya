/**
 * Directory names skipped by default during recursive workspace traversal.
 * Callers explicitly targeting one of these directories as the search root
 * still traverse inside it.
 */
export const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  ".next",
  ".worktrees",
  ".pnpm-store",
  ".venv",
  "venv",
  "build_env",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".gradle",
  ".cache",
  "build",
  "out",
  "coverage",
]);

const BROAD_NON_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico",
  "mp3", "wav", "mp4", "mov", "mkv", "webm",
  "zip", "tar", "gz", "tgz", "7z", "rar",
  "exe", "dll", "so", "dylib", "wasm", "pyc",
  "ttf", "woff", "woff2",
  "sqlite", "sqlite3", "db",
  "safetensors", "ckpt", "onnx", "pt", "pth",
  "pdf",
]);

const EXPLICIT_EXT_TOKEN_RE = /^[a-z0-9][a-z0-9_-]*$/i;

/**
 * Returns true for common binary, media, archive, font, database, and
 * model-weight extensions that waste scan budget during broad text searches.
 */
export function isBroadNonTextArtifact(fileName: string): boolean {
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) return false;
  return BROAD_NON_TEXT_EXTENSIONS.has(fileName.slice(dotIndex + 1).toLowerCase());
}

/**
 * Returns true when a glob pattern explicitly names a file extension in its
 * final path segment (e.g. `*.png`, `**\/*.pdf`, `*.{png,jpg}`, `assets/logo.png`)
 * so explicit user searches are never suppressed by non-text artifact filtering.
 */
export function globTargetsExtension(globPattern: string | undefined): boolean {
  if (!globPattern) return false;
  const trimmed = globPattern.trim();
  if (!trimmed) return false;
  const lastSlash = trimmed.lastIndexOf("/");
  const base = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
  if (!base) return false;

  const dotIndex = base.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === base.length - 1) return false;
  const ext = base.slice(dotIndex + 1);
  if (ext.startsWith("{") && ext.endsWith("}")) {
    const parts = ext.slice(1, -1).split(",").map((part) => part.trim()).filter(Boolean);
    return parts.length > 0 && parts.some((part) => EXPLICIT_EXT_TOKEN_RE.test(part));
  }
  return EXPLICIT_EXT_TOKEN_RE.test(ext);
}
