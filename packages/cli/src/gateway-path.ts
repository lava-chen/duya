import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

function moduleDirOfThisFile(): string | undefined {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
}

function cliInstallDirs(): string[] {
  const dirs: string[] = [];
  const entry = process.argv[1];
  if (entry !== undefined && entry.length > 0) {
    dirs.push(path.dirname(path.resolve(entry)));
  }
  const moduleDir = moduleDirOfThisFile();
  if (moduleDir !== undefined && !dirs.includes(moduleDir)) dirs.push(moduleDir);
  return dirs;
}

/**
 * Candidate locations for the executable `@duya/gateway` entry file, in
 * priority order matching `workerEntryCandidates`.
 */
export function gatewayEntryCandidates(): string[] {
  const candidates: string[] = [];
  for (const dir of cliInstallDirs()) {
    candidates.push(path.resolve(dir, '..', '..', 'gateway', 'bundle', 'gateway-process-entry.js'));
    candidates.push(path.resolve(dir, '..', '..', 'gateway', 'dist', 'index.js'));
    candidates.push(path.resolve(dir, '..', 'gateway-bundle', 'gateway-process-entry.js'));
  }
  candidates.push(path.resolve(process.cwd(), 'packages', 'gateway', 'bundle', 'gateway-process-entry.js'));
  candidates.push(path.resolve(process.cwd(), 'packages', 'gateway', 'dist', 'index.js'));
  return candidates;
}

/**
 * Resolve the Gateway subprocess entry used by headless `duya serve`.
 */
export function resolveHostGatewayPath(): string | undefined {
  const explicit = process.env.DUYA_GATEWAY_ENTRY;
  if (explicit !== undefined && explicit.trim().length > 0) {
    return path.resolve(explicit.trim());
  }
  for (const candidate of gatewayEntryCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}
