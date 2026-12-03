import * as fs from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@duya/agent-protocol', () => ({ CURRENT_HOST_DECLARATION: {}, isPermissionPolicyMode: () => false }));
vi.mock('@duya/host/http-client', () => ({ HostSessionHttpClient: class {}, HostSessionHttpError: class extends Error {} }));
import { createWebBff } from '../../src/server/web-bff.js';

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); });

it('forwards permitted kernel calls and rejects cross-origin and privileged calls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'duya-workbench-proxy-'));
  disposers.push(() => fs.rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'kernel.sock');
  const received: string[] = [];
  const kernel: Server = createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      const raw = buffer.slice(0, index); buffer = buffer.slice(index + 1); received.push(raw);
      const frame = JSON.parse(raw) as { id: string };
      socket.write(`${JSON.stringify({ frame: 'reply', id: frame.id, ok: true, result: { actors: [] } })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => { kernel.once('error', reject); kernel.listen(socketPath, resolve); });
  disposers.push(() => new Promise<void>((resolve, reject) => kernel.close((error) => error ? reject(error) : resolve())));
  const bff = await createWebBff({ hostOrigin: 'http://127.0.0.1:1', hostToken: 'test-token', kernelSocketPath: socketPath });
  disposers.push(() => bff.close());
  const url = bff.origin.replace('http:', 'ws:') + '/api/workbench/kernel';
  const blocked = new WebSocket(url, { origin: 'https://untrusted.invalid' });
  const [handshakeError] = await once(blocked, 'error');
  expect(String(handshakeError)).toContain('403');
  const client = new WebSocket(url, { origin: bff.origin });
  await once(client, 'open');
  client.send(JSON.stringify({ frame: 'call', id: 'one', epoch: null, op: 'actors.list', payload: {} }, null, 2));
  const [reply] = await once(client, 'message');
  expect(JSON.parse(reply.toString()).result).toEqual({ actors: [] });
  expect(received).toHaveLength(1);
  client.send(JSON.stringify({ frame: 'call', id: 'two', epoch: null, op: 'secrets.set', payload: {} }));
  const [code] = await once(client, 'close');
  expect(code).toBe(1008);
  expect(received).toHaveLength(1);
});
