/**
 * smoke-packaged-harness.mjs — End-to-end local Harness lifecycle smoke test
 *
 * Simulates a freshly installed Desktop container (no Vite/Electron rebuild):
 * boots a clean duya-kerneld instance against an empty temp DUYA_DATA_ROOT,
 * bundles docs/examples/harness-echo as a standalone artifact, installs it via
 * @duya/plugin/node, verifies discovery in config.plugins.list, spawns an
 * actor and verifies echo round-trip, disables it and verifies template
 * unregistration, then uninstalls it and verifies cleanup.
 *
 * Usage:
 *   node apps/desktop/scripts/smoke-packaged-harness.mjs
 *   node apps/desktop/scripts/smoke-packaged-harness.mjs --kernel-bin /path/to/duya-kerneld
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectClient, connectWsClient } from '@duya-ai/client-sdk';
import {
  installLocalHarness,
  localHarnessDirectoryName,
  setLocalHarnessEnabled,
  syncLocalHarnessesToKernel,
  uninstallLocalHarness,
} from '@duya/plugin/node';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');

const { values } = parseArgs({
  options: {
    'kernel-bin': { type: 'string' },
  },
});

function resolveKernelBin(explicit) {
  const exe = process.platform === 'win32' ? 'duya-kerneld.exe' : 'duya-kerneld';
  const candidates = [
    explicit?.trim(),
    process.env.DUYA_KERNEL_BIN?.trim(),
    path.join(DESKTOP_ROOT, 'dist-electron', 'bin', exe),
    path.join(REPO_ROOT, 'kernel', 'target', 'debug', exe),
    path.join(REPO_ROOT, 'kernel', 'target', 'release', exe),
  ].filter(Boolean).map(p => path.resolve(p));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate ${exe}.\nSearched:\n${candidates.map(p => `  - ${p}`).join('\n')}\n` +
    'Stage or build it with `npm run -w @duya/desktop stage:kernel` or `npm run kernel:build`.',
  );
}

async function waitForFile(filePath, timeoutMs = 15_000, daemon) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (daemon && (daemon.exitCode !== null || daemon.signalCode !== null)) {
      throw new Error(`duya-kerneld exited early (code=${daemon.exitCode}, signal=${daemon.signalCode})`);
    }
    if (fs.existsSync(filePath)) return;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function connectWithRetry(socketPath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await connectClient(socketPath);
    } catch (error) {
      lastError = error;
      await delay(50);
    }
  }
  throw lastError ?? new Error(`Timed out connecting to ${socketPath}`);
}

async function stopDaemon(daemon) {
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
  const exited = once(daemon, 'exit');
  daemon.kill('SIGTERM');
  const timeout = setTimeout(() => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill('SIGKILL');
    }
  }, 5_000);
  timeout.unref();
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
}

async function main() {
  const kernelBin = resolveKernelBin(values['kernel-bin']);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'duya-packaged-harness-smoke-'));
  const dataDir = path.join(root, 'data');
  const socketPath = path.join(dataDir, 'kernel.sock');
  const artifactDir = path.join(root, 'echo-artifact');
  let daemon;
  let client;
  let wsClient;
  let stderrLog = '';

  try {
    await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });

    // Bundle docs/examples/harness-echo so it runs standalone from <dataDir>/plugins/
    // without relying on workspace node_modules resolution.
    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts', 'build-harness-artifact.mjs'),
        path.join(REPO_ROOT, 'docs', 'examples', 'harness-echo'),
        artifactDir,
      ],
      { cwd: REPO_ROOT, stdio: 'pipe' },
    );
    console.log(`Built standalone echo artifact: ${artifactDir}`);

    const wsToken = randomBytes(32).toString('hex');
    const env = {
      ...process.env,
      DUYA_DATA_ROOT: dataDir,
    };
    for (const key of ['DUYA_KERNEL_WS_URL', 'DUYA_KERNEL_WS_TOKEN', 'DUYA_KERNEL_SOCKET']) {
      delete env[key];
    }

    daemon = spawn(
      kernelBin,
      [
        'serve',
        '--data-dir', dataDir,
        '--socket', socketPath,
        '--ws-listen', '127.0.0.1:0',
        '--ws-token-stdin',
      ],
      { env, stdio: ['pipe', 'ignore', 'pipe'] },
    );
    daemon.stderr.on('data', chunk => {
      stderrLog = (stderrLog + chunk.toString('utf8')).slice(-8_000);
    });
    daemon.stdin.on('error', () => {});
    daemon.stdin.end(wsToken);

    const endpointPath = path.join(dataDir, 'kernel-endpoint.json');
    await waitForFile(socketPath, 15_000, daemon);
    await waitForFile(endpointPath, 15_000, daemon);
    client = await connectWithRetry(socketPath);
    // config.* operations are served on the authenticated WebSocket endpoint
    // (LocalSettings is attached only to the WS listener, not raw UDS).
    const endpoint = JSON.parse(await fsp.readFile(endpointPath, 'utf8'));
    wsClient = await connectWsClient(endpoint.wsUrl, { token: endpoint.token });
    console.log(`Connected to duya-kerneld: ${kernelBin}`);

    // 1. Install local echo harness and sync it to the live Kernel.
    const installResult = await installLocalHarness({
      dataDir,
      sourceDir: artifactDir,
      trust: true,
      client: client.harnesses,
    });
    assert.equal(installResult.id, 'example.echo');
    assert.equal(installResult.harnessName, 'example-echo');
    assert.equal(installResult.enabled, true);

    const syncResult = await syncLocalHarnessesToKernel({
      client: client.harnesses,
      dataDir,
    });
    assert.ok(
      syncResult.registered.includes('example-echo'),
      `Expected example-echo to be registered, got: ${JSON.stringify(syncResult.registered)}`,
    );

    // 2. Verify config.plugins.list reports the installed plugin metadata.
    const listPlugins = async () => wsClient.call('config.plugins.list', { target: 'desktop' });
    const pluginsAfterInstall = await listPlugins();
    const echoEntry = pluginsAfterInstall.find(p => p.id === 'example.echo');
    assert.ok(echoEntry, `Expected example.echo in config.plugins.list: ${JSON.stringify(pluginsAfterInstall)}`);
    assert.equal(echoEntry.harness, 'example-echo');
    assert.equal(echoEntry.enabled, true);
    if ('version' in echoEntry) assert.equal(echoEntry.version, '1.0.0');
    if ('protocol' in echoEntry) assert.equal(echoEntry.protocol, 'example.echo/v1');
    console.log('PASS install + config.plugins.list discovery');

    // 3. Spawn an actor on template "example-echo" and verify echo round-trip.
    const spawnRes = await client.actors.spawn({
      harness_spec: { type: 'template', name: 'example-echo' },
      idempotency_key: `smoke-echo-spawn-${randomUUID()}`,
      mounts: [],
      grants: [],
    });
    const echoText = `packaged-harness-ping-${randomUUID().slice(0, 8)}`;
    await client.channels.send({
      actor_id: spawnRes.actor_id,
      payload: { kind: 'echo', text: echoText },
      priority: 'normal',
      idempotency_key: `smoke-echo-msg-${randomUUID()}`,
    });

    const deadline = Date.now() + 20_000;
    let matchedEntry;
    while (Date.now() < deadline) {
      const { entries } = await client.actors.entries({
        actor_id: spawnRes.actor_id,
        after_seq: 0,
        limit: 50,
      });
      matchedEntry = entries.find(
        entry => entry.kind === 'example.echo' && entry.data?.text === echoText,
      );
      if (matchedEntry) break;
      await delay(100);
    }
    assert.ok(matchedEntry, `Timed out waiting for example.echo entry containing "${echoText}"`);
    assert.equal(matchedEntry.data.count, 1);
    console.log('PASS spawn + echo round-trip');

    // 4. Disable the harness and confirm template unregistration + config update.
    const disableResult = await setLocalHarnessEnabled({
      dataDir,
      id: 'example.echo',
      enabled: false,
      client: client.harnesses,
    });
    assert.equal(disableResult.enabled, false);
    assert.ok(
      disableResult.unregistered.includes('example-echo'),
      `Expected example-echo to be unregistered on disable, got: ${JSON.stringify(disableResult.unregistered)}`,
    );

    const pluginsAfterDisable = await listPlugins();
    const disabledEntry = pluginsAfterDisable.find(p => p.id === 'example.echo');
    assert.ok(disabledEntry, 'Expected example.echo to remain listed after disable');
    assert.equal(disabledEntry.enabled, false);

    // Kernel currently resolves harness templates lazily on wake rather than
    // rejecting actors.spawn synchronously. Verify the actor is never woken
    // and produces no echo entry (or accept a synchronous spawn rejection if
    // the Kernel enforces template existence eagerly in the future).
    const disabledSpawnKey = `smoke-echo-disabled-${randomUUID()}`;
    let disabledSpawnActorId;
    try {
      const disabledSpawn = await client.actors.spawn({
        harness_spec: { type: 'template', name: 'example-echo' },
        idempotency_key: disabledSpawnKey,
        mounts: [],
        grants: [],
      });
      disabledSpawnActorId = disabledSpawn.actor_id;
    } catch {
      // Eager rejection is also acceptable.
    }
    if (disabledSpawnActorId) {
      await client.channels.send({
        actor_id: disabledSpawnActorId,
        payload: { kind: 'echo', text: `should-not-run-${randomUUID().slice(0, 8)}` },
        priority: 'normal',
        idempotency_key: `smoke-echo-disabled-msg-${randomUUID()}`,
      });
      await delay(1_000);
      const { entries: disabledEntries } = await client.actors.entries({
        actor_id: disabledSpawnActorId,
        after_seq: 0,
        limit: 10,
      });
      assert.equal(
        disabledEntries.some(entry => entry.kind === 'example.echo'),
        false,
        `Expected disabled template example-echo not to execute, got: ${JSON.stringify(disabledEntries)}`,
      );
      assert.match(
        stderrLog,
        /harness template not registered; skipping wake/,
        `Expected Kernel stderr to report unregistered template wake skip, got:\n${stderrLog}`,
      );
    }
    console.log('PASS disable + template unregistration');

    // 5. Uninstall the harness and verify plugin directory + list removal.
    const installDir = path.join(dataDir, 'plugins', localHarnessDirectoryName('example.echo'));
    await uninstallLocalHarness({
      dataDir,
      id: 'example.echo',
      client: client.harnesses,
    });
    assert.equal(fs.existsSync(installDir), false, `Expected plugin directory to be removed: ${installDir}`);

    const pluginsAfterUninstall = await listPlugins();
    assert.equal(
      pluginsAfterUninstall.some(p => p.id === 'example.echo'),
      false,
      `Expected example.echo to be removed from config.plugins.list: ${JSON.stringify(pluginsAfterUninstall)}`,
    );
    console.log('PASS uninstall + cleanup');
    console.log('PASS smoke-packaged-harness: install, discover, echo, disable, uninstall');
  } catch (error) {
    if (stderrLog) {
      console.error('--- duya-kerneld stderr ---\n' + stderrLog);
    }
    throw error;
  } finally {
    wsClient?.close();
    client?.close();
    await stopDaemon(daemon);
    await fsp.rm(root, { recursive: true, force: true });
  }
}

await main();
