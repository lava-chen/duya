import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostGatewayControlApiV1 } from '@duya/agent-protocol/gateway-control';
import { HostSessionHttpServer, type HostSessionHttpServerOptions } from '@duya/host/http-server';
import { buildProgram } from '../index.js';

const servers: HostSessionHttpServer[] = [];

function createMockGatewayApi(): HostGatewayControlApiV1 {
  let running = false;
  return {
    async getGatewayStatus() {
      return {
        running,
        ...(running ? { pid: 4242, startedAt: Date.now() - 5000, uptimeSec: 5 } : {}),
        channelCount: 1,
        channels: [{ platform: 'telegram', id: 'chat-99', name: 'General', bound: true }],
      };
    },
    async startGateway() {
      running = true;
      return { ok: true, pid: 4242, readyMs: 12 };
    },
    async stopGateway() {
      const alreadyStopped = !running;
      running = false;
      return { ok: true, stoppedMs: 3, ...(alreadyStopped ? { alreadyStopped: true } : {}) };
    },
    async restartGateway() {
      running = true;
      return { ok: true, pid: 4243, readyMs: 15 };
    },
    async listChannels() {
      return [
        {
          id: 'chat-99',
          platform: 'telegram',
          name: 'General',
          type: 'dm',
          source: 'directory',
          bound: true,
        },
      ];
    },
    async getChannel(id) {
      if (id !== 'chat-99') return null;
      return {
        id: 'chat-99',
        platform: 'telegram',
        name: 'General',
        type: 'dm',
        source: 'directory',
        bound: true,
        duyaSessionId: 'gw-telegram-chat-99',
      };
    },
    async listPlatforms() {
      return [{ platform: 'telegram', enabled: true, connected: true, totalMessages: 7 }];
    },
    async getPlatformStatus(platform) {
      return {
        platform,
        enabled: true,
        connected: true,
        totalMessages: 7,
        running: true,
        streaming: true,
        toolProgress: 'new',
        showReasoning: false,
      };
    },
    async listPlatformStatuses() {
      return [
        {
          platform: 'telegram',
          enabled: true,
          connected: true,
          totalMessages: 7,
          running: true,
          streaming: true,
          toolProgress: 'new',
          showReasoning: false,
        },
      ];
    },
    async sendChannelMessage(input) {
      return {
        ok: true,
        platform: input.platform ?? 'telegram',
        platformChatId: input.chatId ?? 'chat-99',
        platformMsgId: 'cli-msg-1',
      };
    },
    async beginFeishuQr() {
      return { success: false, error: 'unsupported' };
    },
    async pollFeishuQr() {
      return { success: false, error: 'unsupported' };
    },
  };
}

let prevOrigin: string | undefined;
let prevToken: string | undefined;
let stdoutBuf = '';
let stderrBuf = '';

beforeEach(() => {
  prevOrigin = process.env.DUYA_HOST_ORIGIN;
  prevToken = process.env.DUYA_HOST_TOKEN;
  stdoutBuf = '';
  stderrBuf = '';
  process.exitCode = undefined;
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdoutBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderrBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (prevOrigin === undefined) delete process.env.DUYA_HOST_ORIGIN;
  else process.env.DUYA_HOST_ORIGIN = prevOrigin;
  if (prevToken === undefined) delete process.env.DUYA_HOST_TOKEN;
  else process.env.DUYA_HOST_TOKEN = prevToken;
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
});

describe('CLI gateway and channel commands over Host HTTP', () => {
  it('runs gateway and channel subcommands directly against HostSessionHttpServer without cli-api.json', async () => {
    const server = new HostSessionHttpServer({
      api: {} as HostSessionHttpServerOptions['api'],
      taskApi: {} as HostSessionHttpServerOptions['taskApi'],
      gatewayControlApi: createMockGatewayApi(),
      token: 'cli-gateway-test-token',
    });
    servers.push(server);
    await server.listen();

    process.env.DUYA_HOST_ORIGIN = `http://127.0.0.1:${server.port}`;
    process.env.DUYA_HOST_TOKEN = 'cli-gateway-test-token';

    const program = buildProgram();

    await program.parseAsync(['node', 'duya', 'gateway', 'start', '--yes', '--format', 'json']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(JSON.parse(stdoutBuf)).toMatchObject({ ok: true, pid: 4242 });

    stdoutBuf = '';
    await program.parseAsync(['node', 'duya', 'gateway', 'status', '--format', 'json']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(JSON.parse(stdoutBuf)).toMatchObject({ running: true, channelCount: 1 });

    stdoutBuf = '';
    await program.parseAsync(['node', 'duya', 'channel', 'list', '--format', 'json']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(JSON.parse(stdoutBuf).channels).toHaveLength(1);

    stdoutBuf = '';
    await program.parseAsync([
      'node',
      'duya',
      'channel',
      'send',
      'telegram:chat-99',
      'hi there',
      '--format',
      'json',
    ]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(JSON.parse(stdoutBuf)).toMatchObject({ ok: true, platformMsgId: 'cli-msg-1' });

    stdoutBuf = '';
    await program.parseAsync(['node', 'duya', 'gateway', 'stop', '--yes', '--format', 'json']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(JSON.parse(stdoutBuf)).toMatchObject({ ok: true });
    expect(stderrBuf).toBe('');
  });
});
