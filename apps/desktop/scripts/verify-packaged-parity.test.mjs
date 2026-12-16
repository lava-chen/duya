import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createPackage } from '@electron/asar';
import { Arch } from 'electron-builder';
import afterPack from './after-pack.cjs';

const verifier = fileURLToPath(new URL('./verify-packaged-parity.mjs', import.meta.url));
const coding = 'dist-electron/coding-isolated.gz';
const dreaming = 'dist-electron/reflect-worker.mjs';

async function verify(t, { platform = 'linux', arch = 'x64', empty = false, omit, stale, invalid, hook } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'duya-verify-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resources = platform === 'mac'
    ? (arch === 'arm64' ? 'mac-arm64' : 'mac') + '/DUYA.app/Contents/Resources'
    : platform + '-unpacked/resources';
  const appOutDir = path.join(root, 'custom output');
  const archive = hook
    ? path.join(appOutDir, platform === 'mac' ? 'Test Name.app/Contents/Resources' : 'resources', 'app.asar')
    : path.join(root, 'release', resources, 'app.asar');
  await mkdir(path.dirname(archive), { recursive: true });
  if (empty) {
    await writeFile(archive, '');
  } else {
    const src = path.join(root, 'src');
    const files = {
      'package.json': JSON.stringify({ main: 'dist-electron/main.cjs' }),
      'dist/index.html': '<html></html>',
      'dist-electron/main.cjs': 'main()',
      'dist-electron/preload.cjs': 'preload()',
      [coding]: invalid ? 'broken' : gzipSync('coding()'),
      [dreaming]: 'reflect()',
    };
    for (const [file, bytes] of Object.entries(files)) {
      for (const dir of [root, src]) {
        if (dir === src && file === omit) continue;
        const target = path.join(dir, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, dir === src && file === stale ? 'stale' : bytes);
      }
    }
    await createPackage(src, archive);
  }
  if (hook) {
    return afterPack({
      appOutDir,
      arch: Arch[arch],
      electronPlatformName: platform === 'mac' ? 'darwin' : platform,
      packager: { projectDir: root, appInfo: { productFilename: 'Test Name' } },
    });
  }
  const result = spawnSync(process.execPath, [
    verifier, '--project-root', root, '--platform', platform, '--arch', arch,
  ], { encoding: 'utf8' });
  return { status: result.status, log: result.stdout + result.stderr };
}

for (const [platform, arch] of [['linux', 'x64'], ['win', 'x64'], ['mac', 'x64'], ['mac', 'arm64']]) {
  test(`accepts matching ${platform} ${arch} ASAR layout`, async t => {
    const result = await verify(t, { platform, arch });
    assert.equal(result.status, 0, result.log);
  });
}

for (const [name, options, entry] of [
  ['empty archive', { empty: true }, 'package.json'],
  ['missing Coding program', { omit: coding }, coding],
  ['missing Dreaming worker', { omit: dreaming }, dreaming],
  ['stale worker', { stale: dreaming }, dreaming],
  ['broken gzip in both archive and staging', { invalid: true }, coding],
]) {
  test(`rejects ${name}`, async t => {
    const result = await verify(t, options);
    assert.equal(result.status, 1, result.log);
    assert.ok(result.log.includes('[ERROR] app.asar/' + entry), result.log);
  });
}

test('afterPack checks the actual custom macOS bundle path and target architecture', async t => {
  await verify(t, { hook: true, platform: 'mac', arch: 'arm64' });
});

test('afterPack aborts packaging when a worker is missing', async t => {
  await assert.rejects(verify(t, { hook: true, omit: dreaming }), err => err.status === 1);
});

test('a relative resources override fails rather than falling back to another build', () => {
  const result = spawnSync(process.execPath, [verifier, '--resources', 'resources', '--list'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--resources must be an absolute path/);
});
