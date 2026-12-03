import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@duya/agent-protocol', () => ({ CURRENT_HOST_DECLARATION: {}, isPermissionPolicyMode: () => false }));
vi.mock('@duya/host/http-client', () => ({ HostSessionHttpClient: class {}, HostSessionHttpError: class extends Error {} }));
import { createWebBff } from '../../src/server/web-bff.js';
import { createWebWorkbenchFiles } from '../../src/client/workbench-files.js';

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); });

it('serves only files in a currently authorized workspace and refuses traversal and escaping symlinks', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'duya-workbench-files-'));
  disposers.push(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'workspace');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'hello.txt'), 'hello');
  await fs.writeFile(path.join(base, 'secret.txt'), 'secret');
  await fs.symlink(path.join(base, 'secret.txt'), path.join(root, 'escape'));
  let allowed = true;
  const bff = await createWebBff({ hostOrigin: 'http://127.0.0.1:1', hostToken: 'test-token', workbenchFiles: { roots: async () => allowed ? [root] : [] } });
  disposers.push(() => bff.close());
  const files = createWebWorkbenchFiles((input, init) => fetch(new URL(String(input), bff.origin), init));
  expect(await files.list(root, '')).toEqual([{ kind: 'directory', name: 'src', path: 'src' }]);
  expect(await files.read(root, 'src/hello.txt')).toBe('hello');
  await expect(files.read(root, '../secret.txt')).rejects.toThrow();
  await expect(files.read(root, 'escape')).rejects.toThrow();
  await expect(files.read(base, 'secret.txt')).rejects.toThrow();
  allowed = false;
  await expect(files.read(root, 'src/hello.txt')).rejects.toThrow();
});

it('rejects malformed BFF responses in the browser adapter', async () => {
  const files = createWebWorkbenchFiles(async () => new Response(JSON.stringify({ entries: [{ name: 'bad', path: 'bad', kind: 'link' }] }), { status: 200 }));
  await expect(files.list('/repo', '')).rejects.toThrow('Invalid file entry');
  await expect(files.read('/repo', 'a')).rejects.toThrow('Invalid file content');
});
