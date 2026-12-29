import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  kernelReleaseAssetName,
  parseSha256Sums,
  stageKernelBinaryFromRelease,
  verifyBufferSha256,
} from './stage-kernel-binary.mjs';

function makeKernelTarball(tmpDir, assetName, binaryBytes) {
  const srcDir = path.join(tmpDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  const binPath = path.join(srcDir, 'duya-kerneld');
  fs.writeFileSync(binPath, binaryBytes);
  fs.chmodSync(binPath, 0o644); // Verify staging restores +x permissions.
  const archivePath = path.join(tmpDir, assetName);
  execFileSync('tar', ['-czf', archivePath, '-C', srcDir, 'duya-kerneld']);
  return fs.readFileSync(archivePath);
}

test('kernelReleaseAssetName formats linux and darwin names and rejects windows', () => {
  assert.equal(
    kernelReleaseAssetName({ version: '0.1.0', platform: 'linux', arch: 'x64' }),
    'duya-kerneld-0.1.0-linux-x64.tar.gz',
  );
  assert.equal(
    kernelReleaseAssetName({ version: '0.1.0', platform: 'mac', arch: 'arm64' }),
    'duya-kerneld-0.1.0-darwin-arm64.tar.gz',
  );
  assert.throws(
    () => kernelReleaseAssetName({ version: '0.1.0', platform: 'win32', arch: 'x64' }),
    /linux and darwin only/,
  );
});

test('parseSha256Sums parses plain and binary-mode entries and ignores comments', () => {
  const a = 'a'.repeat(64);
  const b = 'B'.repeat(64);
  const sums = parseSha256Sums([
    '# release checksums',
    `${a}  duya-kerneld-0.1.0-linux-x64.tar.gz`,
    `${b} *duya-kerneld-0.1.0-darwin-arm64.tar.gz`,
    '',
  ].join('\n'));
  assert.equal(sums.get('duya-kerneld-0.1.0-linux-x64.tar.gz'), a);
  assert.equal(sums.get('duya-kerneld-0.1.0-darwin-arm64.tar.gz'), b.toLowerCase());
});

test('verifyBufferSha256 accepts matching digest and rejects mismatch', () => {
  const buf = Buffer.from('hello-kernel');
  const digest = crypto.createHash('sha256').update(buf).digest('hex');
  assert.equal(verifyBufferSha256(buf, digest, 'test.tar.gz'), digest);
  assert.throws(
    () => verifyBufferSha256(buf, '0'.repeat(64), 'test.tar.gz'),
    /SHA-256 mismatch for test\.tar\.gz/,
  );
});

test('stageKernelBinaryFromRelease downloads, verifies SHA-256, extracts, and chmods', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duya-stage-release-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const assetName = 'duya-kerneld-0.1.0-linux-x64.tar.gz';
  const expectedBinary = Buffer.from('#!/bin/sh\necho kernel-ok\n');
  const tarball = makeKernelTarball(tmpDir, assetName, expectedBinary);
  const sha = crypto.createHash('sha256').update(tarball).digest('hex');
  const sumsText = `${sha}  ${assetName}\n`;
  const outDir = path.join(tmpDir, 'out-bin');

  const fetchImpl = async (url) => {
    if (url.endsWith('/SHA256SUMS')) return new Response(sumsText, { status: 200 });
    if (url.endsWith(`/${assetName}`)) return new Response(tarball, { status: 200 });
    return new Response('not found', { status: 404 });
  };

  const result = await stageKernelBinaryFromRelease({
    version: '0.1.0',
    repo: 'lava-chen/duya',
    baseUrl: 'https://example.invalid/releases/kernel/v0.1.0',
    platform: 'linux',
    arch: 'x64',
    outDir,
    fetchImpl,
    token: '',
  });

  assert.equal(result.assetName, assetName);
  assert.equal(result.sha256, sha);
  assert.deepEqual(fs.readFileSync(result.destination), expectedBinary);
  if (process.platform !== 'win32') {
    assert.notEqual(fs.statSync(result.destination).mode & 0o111, 0);
  }
});

test('stageKernelBinaryFromRelease rejects tampered tarball and missing SHA256SUMS entry', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duya-stage-release-neg-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const assetName = 'duya-kerneld-0.1.0-darwin-arm64.tar.gz';
  const tarball = makeKernelTarball(tmpDir, assetName, Buffer.from('kernel-bytes'));
  const wrongSha = 'f'.repeat(64);
  const outDir = path.join(tmpDir, 'out-bin');

  await assert.rejects(
    () => stageKernelBinaryFromRelease({
      version: '0.1.0',
      repo: 'lava-chen/duya',
      baseUrl: 'https://example.invalid/releases',
      platform: 'darwin',
      arch: 'arm64',
      outDir,
      fetchImpl: async (url) => {
        if (url.endsWith('/SHA256SUMS')) return new Response(`${wrongSha}  ${assetName}\n`, { status: 200 });
        return new Response(tarball, { status: 200 });
      },
      token: '',
    }),
    /SHA-256 mismatch/,
  );

  await assert.rejects(
    () => stageKernelBinaryFromRelease({
      version: '0.1.0',
      repo: 'lava-chen/duya',
      baseUrl: 'https://example.invalid/releases',
      platform: 'darwin',
      arch: 'arm64',
      outDir,
      fetchImpl: async () => new Response(`${wrongSha}  other-file.tar.gz\n`, { status: 200 }),
      token: '',
    }),
    /SHA256SUMS does not contain an entry/,
  );
});
