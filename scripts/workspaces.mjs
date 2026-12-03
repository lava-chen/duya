import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../', import.meta.url));

export function readWorkspaces(root = repoRoot) {
  const { workspaces } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return new Map(globSync(workspaces.map((pattern) => `${pattern}/package.json`), { cwd: root })
    .sort()
    .map((file) => {
      const manifest = JSON.parse(readFileSync(join(root, file), 'utf8'));
      return [manifest.name, { manifest, directory: file.replace(/\\/g, '/').replace(/\/package\.json$/, '') }];
    }));
}

export function workspaceClosure(workspaces, targets) {
  const ordered = new Map();
  const visiting = new Set();

  function visit(name) {
    if (ordered.has(name)) return;
    if (visiting.has(name)) throw new Error(`Workspace dependency cycle: ${[...visiting, name].join(' -> ')}`);
    const workspace = workspaces.get(name);
    if (!workspace) throw new Error(`Unknown workspace: ${name}`);
    visiting.add(name);

    const { manifest, directory } = workspace;
    for (const dependencies of [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies]) {
      for (const dependency of Object.keys(dependencies ?? {})) {
        const local = workspaces.get(dependency);
        if (!local) continue;
        if (local.directory.startsWith('apps/') && !directory.startsWith('apps/')) {
          throw new Error(`Infrastructure workspace ${name} depends on product workspace ${dependency}`);
        }
        if (directory.startsWith('kernel/') && !local.directory.startsWith('kernel/')) {
          throw new Error(`Kernel workspace ${name} depends on ${dependency} outside kernel/`);
        }
        // Agent runtime stays SDK-only. Its separately bundled browser UI can use the product host.
        if (directory.startsWith('agents/') && local.directory === 'packages/client' && dependencies !== manifest.devDependencies) {
          throw new Error(`Agent workspace ${name} must not depend on ${dependency}`);
        }
        if (directory === 'packages/harness' && local.directory.startsWith('agents/')) {
          throw new Error(`Harness framework ${name} must not depend on agent workspace ${dependency}`);
        }
        visit(dependency);
      }
    }
    visiting.delete(name);
    ordered.set(name, workspace);
  }

  for (const target of targets) visit(target);
  return ordered;
}
