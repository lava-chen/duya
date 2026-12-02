#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { readWorkspaces, repoRoot, workspaceClosure } from './workspaces.mjs';

const { values: { target, paths } } = parseArgs({
  options: {
    target: { type: 'string', multiple: true },
    paths: { type: 'boolean' },
  },
});

const workspaces = readWorkspaces();
const selected = workspaceClosure(workspaces, target ?? workspaces.keys());
if (paths) {
  process.stdout.write(JSON.stringify([...selected.values()].map(({ directory }) => directory)) + '\n');
} else {
  // Product builds invoke this for prerequisites, then run their own pipeline.
  const products = new Set(['@duya/desktop', '@duya/cli', '@duya/web']);
  for (const [name, { manifest }] of selected) {
    if (products.has(name) || !manifest.scripts?.build) continue;
    process.stdout.write(`[build-packages] ${name}\n`);
    const args = ['run', '-w', name, 'build'];
    const options = { cwd: repoRoot, stdio: 'inherit' };
    const result = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm', ...args], options)
      : spawnSync('npm', args, options);
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
