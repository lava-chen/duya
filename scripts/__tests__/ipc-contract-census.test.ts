import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('IPC contract census', () => {
  it('scans the current Desktop tree and does not report variable names as channels', () => {
    const report = execFileSync(process.execPath, ['scripts/ipc-contract-census.mjs'], { encoding: 'utf8' });
    expect(report).toMatch(/\d+ literal registrations, \d+ literal preload invocations/);
    expect(report).toContain('apps/desktop/src/');
    expect(report).toContain('Static candidates only');
    expect(report).not.toMatch(/^  (?:ch|channel)\s*$/m);
  });

  it('makes strict mode reflect the reported candidate count', () => {
    const result = spawnSync(process.execPath, ['scripts/ipc-contract-census.mjs', '--strict'], { encoding: 'utf8' });
    const counts = [...result.stdout.matchAll(/NO LITERAL (?:HANDLER|PRELOAD CALL) FOUND \((\d+)\)/g)];
    expect(counts).toHaveLength(2);
    const candidates = counts.reduce((sum, match) => sum + Number(match[1]), 0);
    expect(result.status).toBe(candidates > 0 ? 1 : 0);
  });
});
