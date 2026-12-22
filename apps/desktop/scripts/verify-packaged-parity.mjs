/**
 * verify-packaged-parity.mjs — Comprehensive packaged build verification
 *
 * Checks all critical artifacts exist in the packaged release directory.
 * Supports Windows, macOS, and Linux.
 *
 * Usage:
 *   node apps/desktop/scripts/verify-packaged-parity.mjs                    # auto-detect platform
 *   node apps/desktop/scripts/verify-packaged-parity.mjs --platform win     # force Windows
 *   node apps/desktop/scripts/verify-packaged-parity.mjs --platform mac     # force macOS
 *   node apps/desktop/scripts/verify-packaged-parity.mjs --platform mac --arch arm64
 *   node apps/desktop/scripts/verify-packaged-parity.mjs --platform linux   # force Linux
 *   node apps/desktop/scripts/verify-packaged-parity.mjs --resources /absolute/path/to/resources
 *   node apps/desktop/scripts/verify-packaged-parity.mjs --list             # list all expected files
 */

import fs from 'fs';
import { requireWindowsExecutableArch } from '../../../scripts/windows-pe.mjs';
import {
  WINDOWS_BRIDGE, WINDOWS_DAEMON, WINDOWS_DESKTOP_WORKER, WINDOWS_RUNTIME_MANIFEST,
  verifyWindowsProviderRuntimeParity,
} from '../../../scripts/windows-provider-package.mjs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { extractFile } from '@electron/asar';
import { fileURLToPath } from 'url';
import { parseArgs } from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const { values } = parseArgs({
  options: {
    'project-root': { type: 'string' },
    resources: { type: 'string' },
    platform: { type: 'string' },
    arch: { type: 'string' },
    list: { type: 'boolean' },
  },
});
const PROJECT_ROOT = path.resolve(values['project-root'] ?? path.join(__dirname, '..'));
const { platform = os.platform(), arch: forceArch, list: listOnly, resources } = values;
if (resources !== undefined && !path.isAbsolute(resources)) {
  throw new Error('--resources must be an absolute path to the packaged resources directory.');
}
if (!['linux', 'win', 'win32', 'mac', 'darwin'].includes(platform)) {
  throw new Error(`Unsupported platform: ${platform}`);
}
if (forceArch && forceArch !== 'arm64' && forceArch !== 'x64') {
  throw new Error(`Unsupported architecture: ${forceArch}. Expected arm64 or x64.`);
}

const targetArch = forceArch || (os.arch() === 'arm64' ? 'arm64' : 'x64');

/**
 * Detect the architecture of a Mach-O binary on macOS.
 * Returns 'arm64', 'x64', or 'unknown'.
 */
function getBinaryArch(filePath) {
  if (platform !== 'darwin' && platform !== 'mac') return 'unknown';
  try {
    const output = execFileSync('file', ['-b', filePath], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    if (output.includes('arm64') || output.includes('aarch64')) return 'arm64';
    if (output.includes('x86_64') || output.includes('x86-64')) return 'x64';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function getReleaseDir() {
  if (resources) return path.dirname(resources);
  const base = path.join(PROJECT_ROOT, 'release');

  if (platform === 'win32' || platform === 'win') {
    return path.join(base, targetArch === 'arm64' ? 'win-arm64-unpacked' : 'win-unpacked');
  }
  if (platform === 'darwin' || platform === 'mac') {
    const outputDir = targetArch === 'arm64' ? 'mac-arm64' : 'mac';
    return path.join(base, outputDir, 'DUYA.app', 'Contents');
  }
  return path.join(base, targetArch === 'arm64' ? 'linux-arm64-unpacked' : 'linux-unpacked');
}

function getResourcesPath() {
  const releaseDir = getReleaseDir();

  if (platform === 'darwin' || platform === 'mac') {
    return path.join(releaseDir, 'Resources');
  }
  return path.join(releaseDir, 'resources');
}

const RESOURCES = resources ?? getResourcesPath();

// electron-builder rewrites package.json, but the shell and both isolated
// programs must be byte-for-byte identical to the files staged by the build.
const payload = [
  'package.json',
  'dist/index.html',
  'dist-electron/main.cjs',
  'dist-electron/preload.cjs',
  'dist-electron/coding-isolated.gz',
  'dist-electron/reflect-worker.mjs',
];

const isWindows = platform === 'win' || platform === 'win32';
const kernelBinaryName = isWindows ? 'duya-kerneld.exe' : 'duya-kerneld';
const kernelBinaryPath = path.join(RESOURCES, 'bin', kernelBinaryName);
const stagedKernelBinaryPath = path.join(PROJECT_ROOT, 'dist-electron', 'bin', kernelBinaryName);
const kernelBinaryLabel = `Kernel binary (bin/${kernelBinaryName})`;

function checkKernelBinary(filePath, stagedPath) {
  if (!fs.existsSync(filePath)) {
    return { status: 'MISSING', detail: 'not found' };
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { status: 'WRONG_TYPE', detail: 'expected file, got directory' };
    }
    if (stat.size === 0) {
      return { status: 'ERROR', detail: 'empty file' };
    }
    if (isWindows) requireWindowsExecutableArch(filePath, targetArch);
    if (!isWindows && (stat.mode & 0o111) === 0) {
      return { status: 'ERROR', detail: 'binary is not executable' };
    }
    // Verify byte-for-byte parity when a staged binary is present so stale
    // binaries left inside release/ cannot pass verification silently.
    if (fs.existsSync(stagedPath)) {
      const packagedBytes = fs.readFileSync(filePath);
      const stagedBytes = fs.readFileSync(stagedPath);
      if (!packagedBytes.equals(stagedBytes)) {
        return { status: 'ERROR', detail: 'does not match staged build' };
      }
    }
    const sizeKB = (stat.size / 1024).toFixed(1);
    return { status: 'OK', detail: `${sizeKB} KB` };
  } catch (err) {
    return { status: 'ERROR', detail: `check failed: ${err.message}` };
  }
}

function checkWindowsProviderRuntime() {
  const filesAt = directory => ({
    daemon: path.join(directory, WINDOWS_DAEMON),
    bridge: path.join(directory, WINDOWS_BRIDGE),
    node: path.join(directory, 'node.exe'),
    nodeLicense: path.join(directory, 'NODE-LICENSE'),
    worker: path.join(directory, WINDOWS_DESKTOP_WORKER),
  });
  const stagedDirectory = path.join(PROJECT_ROOT, 'dist-electron', 'bin');
  const packagedDirectory = path.join(RESOURCES, 'bin');
  try {
    const { commit } = verifyWindowsProviderRuntimeParity({
      architecture: targetArch,
      stagedManifest: path.join(stagedDirectory, WINDOWS_RUNTIME_MANIFEST),
      packagedManifest: path.join(packagedDirectory, WINDOWS_RUNTIME_MANIFEST),
      stagedFiles: filesAt(stagedDirectory),
      packagedFiles: filesAt(packagedDirectory),
    });
    return { status: 'OK', detail: `Windows provider files match staged commit ${commit.slice(0, 12)}` };
  } catch (err) {
    return { status: 'ERROR', detail: err.message };
  }
}

function checkPayload(archive, entry) {
  try {
    const content = extractFile(archive, entry, false);
    if (!content.length) throw new Error('empty file');
    if (entry === 'package.json') {
      if (JSON.parse(content.toString('utf8')).main !== 'dist-electron/main.cjs') {
        throw new Error('unexpected Desktop main entry');
      }
    } else {
      if (!content.equals(fs.readFileSync(path.join(PROJECT_ROOT, entry)))) {
        throw new Error('does not match staged build');
      }
      if (entry === 'dist-electron/coding-isolated.gz' && !gunzipSync(content).length) {
        throw new Error('empty Coding program');
      }
    }
    return { status: 'OK' };
  } catch (err) {
    return { status: 'ERROR', detail: err.message };
  }
}

const CHECKS = {
  'Release directory': [getReleaseDir(), true],
  'Resources directory': [RESOURCES, true],
  [kernelBinaryLabel]: [kernelBinaryPath, false, undefined, () => checkKernelBinary(kernelBinaryPath, stagedKernelBinaryPath)],

  ...(isWindows ? {
    'Windows model provider runtime': [
      path.join(RESOURCES, 'bin', WINDOWS_RUNTIME_MANIFEST), false, undefined, checkWindowsProviderRuntime,
    ],
  } : {
    'POSIX model provider worker': [
      path.join(RESOURCES, 'bin', 'provider-worker.cjs'), false, undefined, () => {
        try {
          const actual = path.join(RESOURCES, 'bin', 'provider-worker.cjs');
          const staged = path.join(PROJECT_ROOT, 'dist-electron', 'posix-provider', 'provider-worker.cjs');
          if (!fs.lstatSync(actual).isFile() || !fs.lstatSync(staged).isFile() ||
              fs.statSync(actual).size === 0 || !fs.readFileSync(actual).equals(fs.readFileSync(staged))) {
            throw new Error('packaged model provider worker does not match staged build');
          }
          return { status: 'OK' };
        } catch (err) {
          return { status: 'ERROR', detail: err.message };
        }
      },
    ],
  }),

  // app.asar payload
  'app.asar': [path.join(RESOURCES, 'app.asar'), false],
  ...Object.fromEntries(payload.map(entry => [
    `app.asar/${entry}`, [path.join(RESOURCES, 'app.asar'), false, entry],
  ])),
};

const results = [];
let totalChecks = 0;
let passed = 0;
let failed = 0;
let skipped = 0;

function checkExists(filePath, isDir = false) {
  if (!fs.existsSync(filePath)) {
    return { status: 'MISSING', detail: 'not found' };
  }

  try {
    const stat = fs.statSync(filePath);
    if (isDir && !stat.isDirectory()) {
      return { status: 'WRONG_TYPE', detail: 'expected directory, got file' };
    }
    if (!isDir && !stat.isFile()) {
      return { status: 'WRONG_TYPE', detail: 'expected file, got directory' };
    }

    if (isDir) {
      const count = fs.readdirSync(filePath).length;
      return { status: 'OK', detail: `${count} entries` };
    }
    const sizeKB = (stat.size / 1024).toFixed(1);
    return { status: 'OK', detail: `${sizeKB} KB` };
  } catch (err) {
    return { status: 'ERROR', detail: `stat failed: ${err.message}` };
  }
}

console.log('\n' + '='.repeat(80));
console.log('  DUYA Packaged Build Verification');
console.log(`  Platform: ${platform}`);
if (platform === 'darwin' || platform === 'mac') {
  console.log(`  Target architecture: ${targetArch}`);
}
console.log(`  Release Dir: ${getReleaseDir()}`);
console.log(`  Resources: ${RESOURCES}`);
console.log('='.repeat(80) + '\n');

if (!listOnly && !fs.existsSync(RESOURCES)) {
  console.error(`  ERROR: Resources directory not found at:\n  ${RESOURCES}\n`);
  console.error('  Run npm run electron:pack or npm run electron:pack:win first.\n');
  process.exit(1);
}

let currentCategory = '';

for (const [label, [filePath, isDir, entry, customCheck]] of Object.entries(CHECKS)) {
  totalChecks++;

  // Extract category for grouping
  const parent = label.startsWith('app.asar/') ? 'app.asar' : 'root';

  if (currentCategory !== parent) {
    currentCategory = parent;
    console.log(`  ▸ ${parent}`);
  }

  if (listOnly) {
    console.log(`    - ${label}: ${filePath}`);
    skipped++;
    continue;
  }

  const result = customCheck
    ? customCheck()
    : entry ? checkPayload(filePath, entry) : checkExists(filePath, isDir);
  results.push({ label, ...result });

  const icon = result.status === 'OK' ? '✓' : result.status === 'MISSING' ? '✗' : '⚠';
  console.log(`    ${icon} ${label}`);

  if (result.status === 'OK') {
    passed++;
  } else if (result.status === 'MISSING') {
    failed++;
    console.error(`      → Expected at: ${filePath}`);
  } else {
    failed++;
    console.error(`      → ${result.detail}`);
  }
}

// =============================================================================
// Native module architecture verification (macOS only)
// Catches cross-compile bugs where arm64 binaries end up in x64 packages
// =============================================================================
if (!listOnly && (platform === 'darwin' || platform === 'mac')) {
  console.log('\n  ▸ Native module architecture');
  const nativeModules = [
    {
      name: kernelBinaryName,
      path: kernelBinaryPath,
      critical: true,
    },
    {
      name: 'better-sqlite3',
      path: path.join(RESOURCES, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'),
      critical: true,
    },
  ];

  for (const mod of nativeModules) {
    if (!fs.existsSync(mod.path)) continue; // Already reported as missing above
    const binArch = getBinaryArch(mod.path);
    const archOk = binArch === targetArch;
    const icon = archOk ? '✓' : '✗';
    console.log(`    ${icon} ${mod.name}: ${binArch} (target: ${targetArch})`);
    if (!archOk) {
      failed++;
      console.error(`      → FATAL: ${mod.name} binary is ${binArch} but target is ${targetArch}`);
      console.error(`      → The packaged app will crash on launch. Rebuild for the correct architecture.`);
    }
  }
}

// Summary
console.log('\n' + '='.repeat(80));
console.log('  SUMMARY');
console.log('='.repeat(80));

// Every expected artifact is required: a missing one is a failure. The
// verifier used to exempt three document-parser entries, but no build has
// produced those artifacts since 86f68e9e retired the sidecar, so the
// exemption only ever printed a permanent non-fatal absence.
if (listOnly) {
  console.log(`  Listed ${totalChecks} expected artifacts.`);
  console.log('  Run without --list to verify.');
} else if (failed === 0) {
  console.log(`  ✓ All ${totalChecks} checks passed.`);
  console.log('');
  console.log('  The packaged build is complete and ready for testing.');
} else {
  // failed may include checks that never landed in `results` — e.g. the
  // native-module arch mismatch increments `failed` but only logs to
  // stdout. Recompute the row list so the SUMMARY matches the exit code
  // (the old branch printed "All N checks passed" while exiting 1).
  const failedRows = results.filter(
    r => r.status !== 'OK'
  );
  console.log(`  ✗ ${failed} check(s) failed out of ${totalChecks}:`);
  console.log('');
  for (const item of failedRows) {
    console.log(`  [${item.status}] ${item.label}`);
  }
  console.log('');
}

console.log(`  Passed: ${passed} | Failed: ${failed} | Skipped: ${skipped}`);
console.log('='.repeat(80) + '\n');

if (!listOnly && failed > 0) {
  process.exit(1);
}
