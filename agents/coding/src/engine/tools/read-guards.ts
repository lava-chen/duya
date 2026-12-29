import { posix } from "node:path";

/**
 * Special device paths that can hang indefinitely or emit unbounded streams
 * when opened for reading. `/dev/null` is intentionally omitted because it
 * returns immediate EOF and is harmless.
 */
export const BLOCKED_DEVICE_PATHS: ReadonlySet<string> = new Set([
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "/dev/full",
  "/dev/stdin",
  "/dev/tty",
  "/dev/console",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/fd/0",
  "/dev/fd/1",
  "/dev/fd/2",
]);

const PROC_STDIO_FD_RE = /^\/proc\/(?:\d+|self)\/fd\/[012]$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function normalizeDevicePath(path: string): string {
  const normalized = posix.normalize(path);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

/**
 * Returns true if `path` refers to a special device or procfs stdio descriptor
 * that must not be read through the file tool.
 */
export function isBlockedDevicePath(path: string): boolean {
  const normalized = normalizeDevicePath(path);
  return BLOCKED_DEVICE_PATHS.has(normalized) || PROC_STDIO_FD_RE.test(normalized);
}

/**
 * Pure check for Windows reserved DOS device names (case- and extension-insensitive
 * on the basename). Does not inspect the host platform so callers control policy.
 */
export function isWindowsReservedDeviceName(fileName: string): boolean {
  const dotIndex = fileName.indexOf(".");
  const stem = (dotIndex === -1 ? fileName : fileName.slice(0, dotIndex)).trimEnd();
  return WINDOWS_RESERVED_DEVICE_RE.test(stem);
}

/**
 * Fast zero-I/O guard rejecting special device paths (and optionally Windows
 * reserved device names) before invoking Kernel `/fs read`.
 */
export function assertReadablePath(
  path: string,
  options?: { checkWindowsReserved?: boolean },
): void {
  const normalized = normalizeDevicePath(path);
  if (isBlockedDevicePath(normalized)) {
    throw new Error(
      `Cannot read special device path "${path}": reading from this device may block indefinitely or return unbounded data.`,
    );
  }
  if (options?.checkWindowsReserved) {
    const fileName = posix.basename(normalized);
    if (fileName && isWindowsReservedDeviceName(fileName)) {
      throw new Error(
        `Cannot read reserved Windows device name "${fileName}" in path "${path}".`,
      );
    }
  }
}
