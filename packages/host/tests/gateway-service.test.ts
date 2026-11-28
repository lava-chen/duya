import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayInitConfigFromFiles } from '../src/gateway/config.js';
import { HostSessionHttpClient, HostSessionHttpError } from '../src/http-client.js';
import { HostSessionHttpServer, type HostSessionHttpServerOptions } from '../src/http-server.js';
import { startLocalHost, type LocalHostHandle } from '../src/local-host.js';

const tempDirs: string[] = [];
const hosts: LocalHostHandle[] = [];
const servers: HostSessionHttpServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Tiny fake gateway subprocess speaking the exact `@duya/gateway` IPC contract.
 * Exposes an HTTP/file/IPC roundtrip without hitting real IM networks.
 */
async function writeFakeGatewayScript(dir: string, eventLogPath: string): Promise<string> {
  const scriptPath = path.join(dir, 'fake-gateway.cjs');
  await fs.writeFile(
    scriptPath,
    `'use strict';
const fs = require('node:fs');
const logPath = ${JSON.stringify(eventLogPath)};
function record(entry) {
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
}
process.on('message', (msg) => {
  record({ fromParent: msg });
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'init') {
    process.send({ type: 'gateway:init:complete', success: true });
    return;
  }
  if (msg.type === 'gateway:getStatus') {
    process.send({
      type: 'gateway:getStatus:response',
      id: msg.id,
      status: {
        running: true,
        autoStart: true,
        adapters: [
          {
            platform: 'telegram',
            running: true,
            health: { connected: true, messageCount: 3 },
            displayConfig: { streaming: true, toolProgress: 'new', showReasoning: false },
          },
        ],
      },
    });
    return;
  }
  if (msg.type === 'gateway:send') {
    process.send({
      type: 'gateway:send:response',
      id: msg.id,
      ok: true,
      platformMsgId: 'msg-fake-42',
    });
    return;
  }
  if (msg.type === 'gateway:inbound:response') {
    return;
  }
});
// Signal ready on next tick, then emit a sample db:request + inbound command test if requested.
setTimeout(() => {
  process.send({ type: 'gateway:ready' });
  if (process.env.FAKE_GATEWAY_EMIT_INBOUND === '1') {
    process.send({
      type: 'gateway:inbound',
      id: 'inb-1',
      kind: 'command',
      command: 'help',
      args: [],
      prompt: '/help',
      platform: 'telegram',
      platformUserId: 'user-1',
      platformMsgId: 'm-1',
      platformChatId: 'chat-1',
    });
  }
}, 20);
setInterval(() => {}, 1000);
`,
  );
  return scriptPath;
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()?.close();
  }
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('buildGatewayInitConfigFromFiles', () => {
  it('reads config.toml, secrets.json, and env overrides without Electron', async () => {
    const dir = await makeTempDir('duya-gw-config-');
    await fs.writeFile(
      path.join(dir, 'config.toml'),
      [
        '[channels]',
        'auto_start = true',
        'workspace = "~/gw-space"',
        '',
        '[channels.adapters.telegram]',
        'enabled = true',
        '',
        '[channels.adapters.feishu]',
        'enabled = true',
        'app_id = "cli_123"',
        '',
        '[gateway_proxy]',
        'global_enabled = false',
        '[gateway_proxy.channels]',
        'telegram = true',
      ].join('\n'),
    );
    await fs.writeFile(
      path.join(dir, 'secrets.json'),
      JSON.stringify({
        'channels.adapters.telegram.credentials.token': 'tg-secret-token',
        'channels.adapters.feishu.credentials.app_secret': 'feishu-secret',
      }),
    );

    const cfg = buildGatewayInitConfigFromFiles(dir, {
      env: { TELEGRAM_BOT_TOKEN_WORK: 'tg-work-token' } as NodeJS.ProcessEnv,
    });

    expect(cfg.autoStart).toBe(true);
    expect(cfg.workingDirectory).toBe('~/gw-space');
    expect(cfg.proxyConfig).toEqual({
      globalEnabled: false,
      channels: { telegram: true },
    });
    expect(cfg.platforms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: 'telegram',
          enabled: true,
          credentials: { token: 'tg-secret-token' },
        }),
        expect.objectContaining({
          platform: 'telegram',
          enabled: true,
          credentials: { token: 'tg-work-token' },
          options: { account: 'work' },
        }),
        expect.objectContaining({
          platform: 'feishu',
          enabled: true,
          credentials: { appId: 'cli_123', appSecret: 'feishu-secret' },
        }),
      ]),
    );
  });
});

describe('standalone Host Gateway lifecycle & HTTP control plane', () => {
  it('runs start/status/channels/platforms/send/restart/stop against a real subprocess without Electron', async () => {
    const dir = await makeTempDir('duya-host-gw-');
    const dataRoot = path.join(dir, 'data');
    await fs.mkdir(dataRoot, { recursive: true });
    await fs.writeFile(
      path.join(dataRoot, 'config.toml'),
      '[channels]\nauto_start = false\n',
    );
    const eventLog = path.join(dir, 'gateway-events.jsonl');
    const fakeGatewayPath = await writeFakeGatewayScript(dir, eventLog);

    const token = 'host-gateway-test-token';
    const host = await startLocalHost({
      dataRoot,
      databasePath: path.join(dataRoot, 'databases', 'duya-main.db'),
      rolloutRoot: path.join(dataRoot, 'sessions'),
      attachmentsRoot: path.join(dataRoot, 'attachments'),
      runtimeFilePath: path.join(dataRoot, 'runtime', 'host-api.json'),
      gatewayPath: fakeGatewayPath,
      gatewayAutoStart: false,
      port: 0,
      token,
    });
    hosts.push(host);

    const client = new HostSessionHttpClient(host.origin, token);

    const beforeStart = await client.getGatewayStatus();
    expect(beforeStart.running).toBe(false);
    expect(beforeStart.channelCount).toBe(0);

    const started = await client.startGateway({ wait: true, timeoutMs: 10_000 });
    expect(started.ok).toBe(true);
    expect(started.pid).toBeGreaterThan(0);

    await client.replaceGatewayChannels('telegram', [
      { id: '123456', name: 'Test Chat', type: 'dm' },
    ]);

    const status = await client.getGatewayStatus();
    expect(status.running).toBe(true);
    expect(status.channelCount).toBe(1);
    expect(status.adapters?.[0]).toMatchObject({ platform: 'telegram', running: true });

    const channels = await client.listChannels('telegram');
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({ id: '123456', platform: 'telegram', name: 'Test Chat', bound: false });

    const info = await client.getChannel('123456');
    expect(info).toMatchObject({ id: '123456', platform: 'telegram', name: 'Test Chat' });

    const platforms = await client.listPlatforms();
    expect(platforms.some((p) => p.platform === 'telegram' && p.connected)).toBe(true);

    const tgStatus = await client.getPlatformStatus('telegram');
    expect(tgStatus).toMatchObject({ platform: 'telegram', running: true, connected: true });

    const sendRes = await client.sendChannelMessage({
      channelId: 'telegram:123456',
      text: 'hello from headless host',
    });
    expect(sendRes).toEqual({
      ok: true,
      platform: 'telegram',
      platformChatId: '123456',
      platformMsgId: 'msg-fake-42',
    });

    // Verify allowlist gating, inbound command handling (/help -> gateway:send), and session creation
    await client.addGatewayAllowlistEntry('telegram', 'allowed-user');
    await expect(client.isGatewayUserAllowed('telegram', 'allowed-user')).resolves.toBe(true);
    await expect(client.isGatewayUserAllowed('telegram', 'blocked-user')).resolves.toBe(false);

    const sessionId = await host.gateway!.resolveOrCreateGatewaySession('telegram', '123456', 'allowed-user');
    expect(sessionId).toBe('gw-telegram-123456');
    expect(host.gateway!.isGatewaySession(sessionId)).toBe(true);

    const updatedInfo = await client.getChannel('123456');
    expect(updatedInfo?.bound).toBe(true);
    expect(updatedInfo?.duyaSessionId).toBe(sessionId);

    const restarted = await client.restartGateway({ wait: true, timeoutMs: 10_000 });
    expect(restarted.ok).toBe(true);
    expect(restarted.pid).toBeGreaterThan(0);

    const stopped = await client.stopGateway();
    expect(stopped.ok).toBe(true);
    const afterStop = await client.getGatewayStatus();
    expect(afterStop.running).toBe(false);

    const rawLog = await fs.readFile(eventLog, 'utf8');
    expect(rawLog).toContain('"type":"init"');
    expect(rawLog).toContain('"type":"gateway:send"');
    expect(rawLog).toContain('hello from headless host');
  }, 30_000);

  it('handles inbound allowlist checks, /help command execution, and outbound delivery without Electron', async () => {
    const dir = await makeTempDir('duya-host-gw-inbound-');
    const dataRoot = path.join(dir, 'data');
    await fs.mkdir(dataRoot, { recursive: true });
    await fs.writeFile(path.join(dataRoot, 'config.toml'), '[channels]\nauto_start = false\n');
    const eventLog = path.join(dir, 'gateway-inbound-events.jsonl');
    const fakeGatewayPath = await writeFakeGatewayScript(dir, eventLog);

    const prevEmit = process.env.FAKE_GATEWAY_EMIT_INBOUND;
    process.env.FAKE_GATEWAY_EMIT_INBOUND = '1';
    try {
      const host = await startLocalHost({
        dataRoot,
        databasePath: path.join(dataRoot, 'databases', 'duya-main.db'),
        rolloutRoot: path.join(dataRoot, 'sessions'),
        attachmentsRoot: path.join(dataRoot, 'attachments'),
        runtimeFilePath: path.join(dataRoot, 'runtime', 'host-api.json'),
        gatewayPath: fakeGatewayPath,
        gatewayAutoStart: false,
        port: 0,
        token: 'inbound-token',
      });
      hosts.push(host);

      const client = new HostSessionHttpClient(host.origin, 'inbound-token');
      await client.startGateway({ wait: true, timeoutMs: 10_000 });

      // Wait briefly for the fake gateway to emit `/help` inbound command and receive `gateway:send`.
      await new Promise((resolve) => setTimeout(resolve, 250));
      const log = await fs.readFile(eventLog, 'utf8');
      expect(log).toContain('"type":"gateway:inbound:response"');
      expect(log).toContain('"authorized":true');
      expect(log).toContain('"type":"gateway:send"');
      expect(log).toContain('/new');
      expect(log).toContain('/status');
    } finally {
      if (prevEmit === undefined) delete process.env.FAKE_GATEWAY_EMIT_INBOUND;
      else process.env.FAKE_GATEWAY_EMIT_INBOUND = prevEmit;
    }
  }, 30_000);

  it('answers 404 gateway_control_unavailable when Host is composed without gatewayControlApi', async () => {
    const server = new HostSessionHttpServer({
      api: {} as HostSessionHttpServerOptions['api'],
      taskApi: {} as HostSessionHttpServerOptions['taskApi'],
      token: 'no-gateway-token',
    });
    servers.push(server);
    await server.listen();

    const client = new HostSessionHttpClient(`http://127.0.0.1:${server.port}`, 'no-gateway-token');
    await expect(client.getGatewayStatus()).rejects.toMatchObject({
      name: HostSessionHttpError.name,
      status: 404,
      code: 'gateway_control_unavailable',
    });
  });
});
