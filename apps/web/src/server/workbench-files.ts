import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';

export interface WorkbenchFilesAccess {
  /** Returns the current workspace roots authorized by the host. */
  roots(): Promise<ReadonlyArray<string>>;
}

export class WorkbenchFileError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function validRelative(value: string): boolean {
  return !value.includes('\0') && !path.isAbsolute(value) && !value.includes('\\') &&
    !value.split('/').some((part) => part === '..' || part === '.');
}

export async function readWorkbenchFiles(access: WorkbenchFilesAccess, root: string, relative: string, mode: 'list' | 'read') {
  if (!root || root.length > 4096 || relative.length > 4096 || !validRelative(relative)) {
    throw new WorkbenchFileError(400, 'invalid_file_path');
  }
  const roots = await access.roots();
  if (!roots.includes(root)) throw new WorkbenchFileError(403, 'workspace_not_available');
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = await realpath(root);
    realTarget = await realpath(path.join(realRoot, relative));
  } catch {
    throw new WorkbenchFileError(404, 'file_not_found');
  }
  const inside = path.relative(realRoot, realTarget);
  if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    throw new WorkbenchFileError(403, 'file_outside_workspace');
  }
  if (mode === 'list') {
    const entries = await readdir(realTarget, { withFileTypes: true });
    return { entries: entries.filter((entry) => entry.isFile() || entry.isDirectory()).map((entry) => ({ name: entry.name, path: relative ? `${relative}/${entry.name}` : entry.name, kind: entry.isDirectory() ? 'directory' : 'file' })).sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1) };
  }
  const file = await open(realTarget, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new WorkbenchFileError(400, 'not_a_file');
    if (stat.size > 1024 * 1024) throw new WorkbenchFileError(413, 'file_too_large');
    const buffer = Buffer.alloc(1024 * 1024 + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 1024 * 1024) throw new WorkbenchFileError(413, 'file_too_large');
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) throw new WorkbenchFileError(415, 'binary_file');
    try { return { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }; }
    catch { throw new WorkbenchFileError(415, 'binary_file'); }
  } finally { await file.close(); }
}
