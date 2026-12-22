import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createPackage } from '@electron/asar';
import { Arch } from 'electron-builder';
import afterPack from './after-pack.cjs';
import {
  WINDOWS_BRIDGE, WINDOWS_DAEMON, WINDOWS_DESKTOP_WORKER, WINDOWS_RUNTIME_MANIFEST,
  stampWindowsNativeBuild, writeWindowsProviderRuntimeManifest,
} from '../../../scripts/windows-provider-package.mjs';

const verifier = fileURLToPath(new URL('./verify-packaged-parity.mjs', import.meta.url));
const coding = 'dist-electron/coding-isolated.gz';
const dreaming = 'dist-electron/reflect-worker.mjs';

function makeMachO(arch) {
  const buf = Buffer.alloc(32);
  buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  buf.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4); // cputype
  buf.writeUInt32LE(0, 8); // cpusubtype
  buf.writeUInt32LE(2, 12); // MH_EXECUTE
  return buf;
}

function makePe(arch) {
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(128, 0x3c);
  bytes.writeUInt32LE(0x4550, 128);
  bytes.writeUInt16LE(arch === "arm64" ? 0xaa64 : 0x8664, 132);
  bytes.writeUInt16LE(240, 148);
  bytes.writeUInt16LE(2, 150);
  bytes.writeUInt16LE(0x20b, 152);
  return bytes;
}

async function verify(t, {
  platform = 'linux',
  arch = 'x64',
  empty = false,
  omit,
  stale,
  invalid,
  hook,
  kernel = 'present',
  kernelArch,
  bridge = 'present',
  providerWorker = 'present',
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'duya-verify-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const isWin = platform === 'win' || platform === 'win32';
  const isMac = platform === 'mac' || platform === 'darwin';
  const resources = isMac
    ? (arch === 'arm64' ? 'mac-arm64' : 'mac') + '/DUYA.app/Contents/Resources'
    : (isWin ? 'win' : 'linux') + (arch === 'arm64' ? '-arm64' : '') + '-unpacked/resources';
  const appOutDir = path.join(root, 'custom output');
  const resourcesDir = hook
    ? path.join(appOutDir, isMac ? 'Test Name.app/Contents/Resources' : 'resources')
    : path.join(root, 'release', resources);
  const archive = path.join(resourcesDir, 'app.asar');
  await mkdir(path.dirname(archive), { recursive: true });
  const kernelBinName = isWin ? 'duya-kerneld.exe' : 'duya-kerneld';
  const kernelBytes = isMac ? makeMachO(kernelArch ?? arch) : isWin ? makePe(kernelArch ?? arch) : Buffer.from('duya-kerneld-fixture');
  const stagedKernel = path.join(root, 'dist-electron', 'bin', kernelBinName);
  await mkdir(path.dirname(stagedKernel), { recursive: true });
  await writeFile(stagedKernel, kernelBytes);
  if (!isWin) await chmod(stagedKernel, 0o755);
  if (kernel !== 'missing') {
    const packagedKernel = path.join(resourcesDir, 'bin', kernelBinName);
    await mkdir(path.dirname(packagedKernel), { recursive: true });
    if (kernel === 'empty') {
      await writeFile(packagedKernel, '');
    } else if (kernel === 'stale') {
      const staleBytes = Buffer.from('stale-kernel-binary');
      await writeFile(packagedKernel, staleBytes);
    } else {
      await writeFile(packagedKernel, kernelBytes);
    }
    if (!isWin) await chmod(packagedKernel, kernel === 'non-executable' ? 0o644 : 0o755);
  }
  if (!isWin) {
    const stage = path.join(root, 'dist-electron', 'posix-provider');
    await mkdir(stage, { recursive: true });
    await mkdir(path.join(resourcesDir, 'bin'), { recursive: true });
    await writeFile(path.join(stage, 'provider-worker.cjs'), '/* bundled worker fixture */');
    if (providerWorker !== 'missing') await writeFile(path.join(resourcesDir, 'bin', 'provider-worker.cjs'),
      providerWorker === 'present' ? '/* bundled worker fixture */' : '/* stale bytes */');
  }
  if (isWin && (!kernelArch || kernelArch === arch)) {
    const staged = path.join(root, 'dist-electron', 'bin');
    const out = path.join(resourcesDir, 'bin');
    const roles = {
      daemon: WINDOWS_DAEMON, bridge: WINDOWS_BRIDGE, node: 'node.exe',
      nodeLicense: 'NODE-LICENSE', worker: WINDOWS_DESKTOP_WORKER,
    };
    for (const [role, filename] of Object.entries(roles)) {
      if (role === 'daemon') continue;
      const bytes = role === 'bridge' || role === 'node' ? makePe(arch) : Buffer.from(role);
      await writeFile(path.join(staged, filename), bytes);
      if (role !== 'bridge' || bridge !== 'missing') {
        await writeFile(path.join(out, filename), role === 'bridge' && bridge === 'stale' ? makePe(arch === 'arm64' ? 'x64' : 'arm64') : bytes);
      }
    }
    const commit = 'a'.repeat(40);
    const nativeManifest = stampWindowsNativeBuild(staged, { architecture: arch, commit });
    writeWindowsProviderRuntimeManifest(path.join(staged, WINDOWS_RUNTIME_MANIFEST), {
      architecture: arch, commit, nativeManifest,
      files: Object.fromEntries(Object.entries(roles).map(([role, file]) => [role, path.join(staged, file)])),
    });
    await copyFile(path.join(staged, WINDOWS_RUNTIME_MANIFEST), path.join(out, WINDOWS_RUNTIME_MANIFEST));
  }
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

for (const [platform, arch] of [['linux', 'x64'], ['linux', 'arm64'], ['win', 'x64'], ['win', 'arm64'], ['mac', 'x64'], ['mac', 'arm64']]) {
  test(`accepts matching ${platform} ${arch} ASAR layout`, async t => {
    const result = await verify(t, { platform, arch });
    assert.equal(result.status, 0, result.log);
  });
}

test('rejects missing or wrong-architecture Windows provider bridge after packaging', async t => {
  for (const bridge of ['missing', 'stale']) {
    const result = await verify(t, { platform: 'win', arch: 'arm64', bridge });
    assert.equal(result.status, 1, result.log);
    assert.match(result.log, /\[ERROR\] Windows model provider runtime/);
  }
});

test("rejects the wrong Windows Kernel architecture even when staged bytes match", async t => {
  const result = await verify(t, { platform: 'win', arch: 'arm64', kernelArch: 'x64' });
  assert.notEqual(result.status, 0, result.log);
  assert.match(result.log, /expected arm64/);
});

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

test('rejects missing bin/duya-kerneld', async t => {
  const result = await verify(t, { kernel: 'missing' });
  assert.equal(result.status, 1, result.log);
  assert.ok(result.log.includes('[MISSING] Kernel binary (bin/duya-kerneld)'), result.log);
});

test('rejects empty bin/duya-kerneld', async t => {
  const result = await verify(t, { kernel: 'empty' });
  assert.equal(result.status, 1, result.log);
  assert.ok(result.log.includes('[ERROR] Kernel binary (bin/duya-kerneld)'), result.log);
  assert.match(result.log, /empty file/);
});

test('rejects non-executable bin/duya-kerneld on Linux', async t => {
  const result = await verify(t, { platform: 'linux', kernel: 'non-executable' });
  assert.equal(result.status, 1, result.log);
  assert.ok(result.log.includes('[ERROR] Kernel binary (bin/duya-kerneld)'), result.log);
  assert.match(result.log, /not executable/);
});

test('rejects stale bin/duya-kerneld mismatching staged binary', async t => {
  const result = await verify(t, { kernel: 'stale' });
  assert.equal(result.status, 1, result.log);
  assert.ok(result.log.includes('[ERROR] Kernel binary (bin/duya-kerneld)'), result.log);
  assert.match(result.log, /does not match staged build/);
});

test('rejects wrong-architecture macOS bin/duya-kerneld', async t => {
  const result = await verify(t, { platform: 'mac', arch: 'arm64', kernelArch: 'x64' });
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /FATAL: duya-kerneld binary is x64 but target is arm64/);
});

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


test('rejects missing or stale native POSIX provider worker', async t => {
  for (const state of ['missing', 'stale']) {
    const result = await verify(t, { platform: 'darwin', providerWorker: state });
    assert.notEqual(result.status, 0, result.log);
    assert.match(result.log, /POSIX model provider worker/);
  }
});
