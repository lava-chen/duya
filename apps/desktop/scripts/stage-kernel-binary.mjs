/**
 * stage-kernel-binary.mjs — Stage the native duya-kerneld binary for packaging
 *
 * Copies the built Rust Kernel daemon into apps/desktop/dist-electron/bin/ so
 * electron-builder bundles it via extraResources and verify-packaged-parity.mjs
 * can verify byte-for-byte parity.
 *
 * Usage:
 *   node apps/desktop/scripts/stage-kernel-binary.mjs
 *   node apps/desktop/scripts/stage-kernel-binary.mjs --source kernel/target/release/duya-kerneld --platform linux
 *   node apps/desktop/scripts/stage-kernel-binary.mjs --from-release --platform darwin --arch arm64
 *   node apps/desktop/scripts/stage-kernel-binary.mjs --from-release --version 0.1.0 --repo lava-chen/duya
 *   node apps/desktop/scripts/stage-kernel-binary.mjs --out-dir /path/to/bin --platform darwin
 */

import crypto from 'node:crypto';
import { requireWindowsExecutableArch } from '../../../scripts/windows-pe.mjs';
import {
  WINDOWS_BRIDGE, WINDOWS_DAEMON, WINDOWS_DESKTOP_WORKER, WINDOWS_RUNTIME_MANIFEST,
  checkedSourceCommit, verifyWindowsNativeBuild, writeWindowsProviderRuntimeManifest,
} from '../../../scripts/windows-provider-package.mjs';
import { findNodeLicense } from '../../cli/scripts/package-layout.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DESKTOP_ROOT = path.resolve(__dirname, '..');
const DEFAULT_REPO_ROOT = path.resolve(DEFAULT_DESKTOP_ROOT, '..', '..');
const DEFAULT_OUT_DIR = path.join(DEFAULT_DESKTOP_ROOT, 'dist-electron', 'bin');

function normalizePlatform(platform = process.platform) {
  if (platform === 'mac' || platform === 'darwin') return 'darwin';
  if (platform === 'win' || platform === 'win32') return 'win32';
  if (platform === 'linux') return 'linux';
  throw new Error(`Unsupported platform: ${platform}. Expected linux, darwin, or win32.`);
}

export function normalizeArch(arch = process.arch) {
  if (arch === 'x64' || arch === 'amd64' || arch === 'x86_64') return 'x64';
  if (arch === 'arm64' || arch === 'aarch64') return 'arm64';
  throw new Error(`Unsupported architecture: ${arch}. Expected x64 or arm64.`);
}

function kernelBinaryName(platform) {
  return normalizePlatform(platform) === 'win32' ? 'duya-kerneld.exe' : 'duya-kerneld';
}

export function kernelReleaseAssetName({ version, platform = process.platform, arch = process.arch }) {
  if (!version || typeof version !== 'string' || !version.trim()) {
    throw new Error('Missing Kernel release version.');
  }
  const normalizedPlatform = normalizePlatform(platform);
  if (normalizedPlatform === 'win32') {
    throw new Error('Published kernel/v* release binaries currently cover linux and darwin only.');
  }
  const normalizedArch = normalizeArch(arch);
  return `duya-kerneld-${version.trim()}-${normalizedPlatform}-${normalizedArch}.tar.gz`;
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = match[2].trim();
    if (filename) map.set(filename, digest);
  }
  return map;
}

export function verifyBufferSha256(buffer, expectedHex, label = 'artifact') {
  if (!expectedHex || !/^[0-9a-fA-F]{64}$/.test(expectedHex)) {
    throw new Error(`Invalid expected SHA-256 checksum for ${label}.`);
  }
  const actual = crypto.createHash('sha256').update(buffer).digest('hex');
  const expected = expectedHex.toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}.`);
  }
  return actual;
}

export function readDesktopKernelConfig(desktopRoot = DEFAULT_DESKTOP_ROOT) {
  const pkgPath = path.join(desktopRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const kernelVersion = pkg?.duya?.kernelVersion;
  const kernelReleaseRepo = pkg?.duya?.kernelReleaseRepo;
  if (typeof kernelVersion !== 'string' || !kernelVersion.trim()) {
    throw new Error(`Missing duya.kernelVersion in ${pkgPath}`);
  }
  if (typeof kernelReleaseRepo !== 'string' || !kernelReleaseRepo.trim()) {
    throw new Error(`Missing duya.kernelReleaseRepo in ${pkgPath}`);
  }
  return { version: kernelVersion.trim(), repo: kernelReleaseRepo.trim() };
}

function missingKernelMessage(searched) {
  const checked = searched.length > 0 ? `\nSearched:\n${searched.map(p => `  - ${p}`).join('\n')}` : '';
  return [
    'Could not locate duya-kerneld binary to stage for Desktop packaging.',
    checked,
    'Build the Kernel first with:',
    '  npm run kernel:build',
    'or for a release binary:',
    '  cargo build --manifest-path kernel/Cargo.toml --release -p kerneld --bin duya-kerneld',
  ].filter(Boolean).join('\n');
}

/**
 * Resolve the path to a built duya-kerneld binary.
 * Preference order: explicit source, DUYA_KERNEL_BIN, DUYA_KERNELD_BIN,
 * kernel/target/release, then kernel/target/debug.
 */
export function resolveKernelBinarySource({
  source,
  platform = process.platform,
  arch = process.arch,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const normalized = normalizePlatform(platform);
  const binName = kernelBinaryName(normalized);
  const explicitCandidates = [
    source?.trim(),
    process.env.DUYA_KERNEL_BIN?.trim(),
    process.env.DUYA_KERNELD_BIN?.trim(),
  ].filter(Boolean);

  // When an explicit source path is provided, fail fast instead of silently
  // falling back to a potentially stale or wrong-architecture build.
  if (source?.trim()) {
    const resolved = path.resolve(source.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(missingKernelMessage([resolved]));
    }
    return resolved;
  }

  const candidates = [
    ...explicitCandidates.map(p => path.resolve(p)),
    path.join(repoRoot, 'kernel', 'target', 'release', binName),
    path.join(repoRoot, 'kernel', 'target', 'debug', binName),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  throw new Error(missingKernelMessage(candidates));
}

/**
 * Copy the resolved duya-kerneld binary into outDir with executable permissions
 * on POSIX platforms.
 */
export function stageKernelBinary({
  source,
  outDir = DEFAULT_OUT_DIR,
  platform = process.platform,
  arch = process.arch,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const normalized = normalizePlatform(platform);
  const binName = kernelBinaryName(normalized);
  const resolvedSource = resolveKernelBinarySource({ source, platform: normalized, repoRoot });
  if (normalized === 'win32') requireWindowsExecutableArch(resolvedSource, normalizeArch(arch));
  const resolvedOutDir = path.resolve(outDir);
  const destination = path.join(resolvedOutDir, binName);

  fs.mkdirSync(resolvedOutDir, { recursive: true });
  fs.copyFileSync(resolvedSource, destination);

  // Preserve executable bit on POSIX even if the source filesystem or artifact
  // transport stripped permissions.
  if (normalized !== 'win32') {
    fs.chmodSync(destination, 0o755);
  }

  const stat = fs.statSync(destination);
  if (stat.size === 0) {
    throw new Error(`Staged Kernel binary is empty: ${destination}`);
  }

  const sizeMB = (stat.size / (1024 * 1024)).toFixed(2);
  console.log(`Staged ${binName} (${sizeMB} MB, ${stat.size} bytes): ${resolvedSource} -> ${destination}`);

  return { source: resolvedSource, destination, size: stat.size, platform: normalized };
}

/** Stage only bytes from the exact native Windows build checked by its receipt. */
export function stageWindowsDesktopProviderRuntime({
  source, outDir = DEFAULT_OUT_DIR, arch = process.arch, repoRoot = DEFAULT_REPO_ROOT,
  worker = path.join(DEFAULT_OUT_DIR, WINDOWS_DESKTOP_WORKER),
  node = process.execPath, nodeLicense = findNodeLicense(node, 'win32'),
  commit = checkedSourceCommit(repoRoot),
} = {}) {
  const architecture = normalizeArch(arch);
  const daemon = resolveKernelBinarySource({ source, platform: 'win32', repoRoot });
  const { bridge, manifest: nativeManifest } = verifyWindowsNativeBuild(daemon, { architecture, commit });
  requireWindowsExecutableArch(node, architecture);
  const output = path.resolve(outDir);
  const sources = { daemon, bridge, node, nodeLicense, worker };
  const destinations = {
    daemon: path.join(output, WINDOWS_DAEMON),
    bridge: path.join(output, WINDOWS_BRIDGE),
    node: path.join(output, 'node.exe'),
    nodeLicense: path.join(output, 'NODE-LICENSE'),
    worker: path.join(output, WINDOWS_DESKTOP_WORKER),
  };
  for (const file of Object.values(sources)) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size === 0) throw new Error(`Missing Windows Desktop runtime file: ${file}`);
  }
  fs.mkdirSync(output, { recursive: true });
  for (const [role, destination] of Object.entries(destinations)) {
    if (path.resolve(sources[role]) === destination) continue;
    const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
    try {
      fs.copyFileSync(sources[role], temporary, fs.constants.COPYFILE_EXCL);
      fs.renameSync(temporary, destination);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  writeWindowsProviderRuntimeManifest(path.join(output, WINDOWS_RUNTIME_MANIFEST), {
    architecture, commit, files: destinations, nativeManifest,
  });
  return destinations;
}

/**
 * Download a pinned kernel/v<version> release tarball, verify its SHA-256
 * against SHA256SUMS, extract duya-kerneld, and stage it into outDir.
 */
export async function stageKernelBinaryFromRelease({
  version,
  repo,
  baseUrl,
  platform = process.platform,
  arch = process.arch,
  outDir = DEFAULT_OUT_DIR,
  desktopRoot = DEFAULT_DESKTOP_ROOT,
  fetchImpl = globalThis.fetch,
  token,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is required to download Kernel release artifacts.');
  }
  const defaults = !version || !repo ? readDesktopKernelConfig(desktopRoot) : undefined;
  const resolvedVersion = (version ?? defaults?.version)?.trim();
  const resolvedRepo = (repo ?? defaults?.repo)?.trim();
  const normalizedPlatform = normalizePlatform(platform);
  const normalizedArch = normalizeArch(arch);
  const binName = kernelBinaryName(normalizedPlatform);
  const assetName = kernelReleaseAssetName({
    version: resolvedVersion,
    platform: normalizedPlatform,
    arch: normalizedArch,
  });

  const resolvedBaseUrl = (
    baseUrl
    || process.env.DUYA_KERNEL_RELEASE_BASE_URL
    || `https://github.com/${resolvedRepo}/releases/download/kernel%2Fv${encodeURIComponent(resolvedVersion)}`
  ).replace(/\/+$/, '');

  const authToken = (token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim();
  const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};

  async function download(filename) {
    const url = `${resolvedBaseUrl}/${encodeURIComponent(filename)}`;
    const response = await fetchImpl(url, { headers, redirect: 'follow' });
    if (!response.ok) {
      throw new Error(`Failed to download ${filename} from ${url}: HTTP ${response.status} ${response.statusText || ''}`.trim());
    }
    return Buffer.from(await response.arrayBuffer());
  }

  const sumsBuffer = await download('SHA256SUMS');
  const sums = parseSha256Sums(sumsBuffer.toString('utf8'));
  const expectedSha256 = sums.get(assetName);
  if (!expectedSha256) {
    throw new Error(`SHA256SUMS does not contain an entry for ${assetName}.`);
  }

  const archiveBuffer = await download(assetName);
  const sha256 = verifyBufferSha256(archiveBuffer, expectedSha256, assetName);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duya-kernel-stage-'));
  try {
    const archivePath = path.join(tmpDir, assetName);
    const extractDir = path.join(tmpDir, 'extract');
    fs.writeFileSync(archivePath, archiveBuffer);
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir], { stdio: 'inherit' });

    const extractedBinary = path.join(extractDir, binName);
    if (!fs.existsSync(extractedBinary)) {
      throw new Error(`Archive ${assetName} did not contain ${binName} at archive root.`);
    }
    const extractedStat = fs.lstatSync(extractedBinary);
    if (!extractedStat.isFile() || extractedStat.size === 0) {
      throw new Error(`Extracted ${binName} from ${assetName} is not a non-empty regular file.`);
    }

    const resolvedOutDir = path.resolve(outDir);
    const destination = path.join(resolvedOutDir, binName);
    fs.mkdirSync(resolvedOutDir, { recursive: true });
    fs.copyFileSync(extractedBinary, destination);
    if (normalizedPlatform !== 'win32') {
      fs.chmodSync(destination, 0o755);
    }

    const destStat = fs.statSync(destination);
    const sizeMB = (destStat.size / (1024 * 1024)).toFixed(2);
    console.log(
      `Staged ${binName} from kernel/v${resolvedVersion} (${assetName}, sha256:${sha256.slice(0, 12)}..., ${sizeMB} MB) -> ${destination}`,
    );

    return {
      version: resolvedVersion,
      assetName,
      sha256,
      destination,
      size: destStat.size,
      platform: normalizedPlatform,
      arch: normalizedArch,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      'out-dir': { type: 'string' },
      platform: { type: 'string' },
      arch: { type: 'string' },
      'from-release': { type: 'boolean' },
      version: { type: 'string' },
      repo: { type: 'string' },
      'base-url': { type: 'string' },
    },
  });

  if (values['from-release']) {
    await stageKernelBinaryFromRelease({
      version: values.version,
      repo: values.repo,
      baseUrl: values['base-url'],
      platform: values.platform,
      arch: values.arch,
      outDir: values['out-dir'],
    });
    return;
  }

  if (normalizePlatform(values.platform) === 'win32') {
    stageWindowsDesktopProviderRuntime({ source: values.source, outDir: values['out-dir'], arch: values.arch });
  } else {
    stageKernelBinary({
      source: values.source,
      outDir: values['out-dir'],
      platform: values.platform,
      arch: values.arch,
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
