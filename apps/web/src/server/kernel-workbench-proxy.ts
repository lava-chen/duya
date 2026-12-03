import { createConnection, type Socket } from 'node:net';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const MAX_CLIENTS = 16;
const CLIENT_OPS = new Set([
  'actors.list', 'actors.get', 'actors.entries',
  'channels.send', 'traps.list', 'traps.resolve', 'journal.watch', 'journal.unwatch',
]);

function allowedFrame(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const frame = value as Record<string, unknown>;
  if (frame.frame !== 'call' || typeof frame.id !== 'string' || frame.id.length > 128 ||
      (frame.epoch !== null && frame.epoch !== undefined) || typeof frame.op !== 'string' ||
      !frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) return false;
  if (frame.op === 'actors.signal') return (frame.payload as Record<string, unknown>).signal === 'CANCEL';
  return CLIENT_OPS.has(frame.op);
}

/** Same-origin, restricted control-plane bridge to the local kernel socket. */
export function attachKernelWorkbenchProxy(server: Server, socketPath: string, getOrigin: () => string): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  const upstreams = new Set<Socket>();
  const onUpgrade = (request: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const origin = getOrigin();
    if (request.url !== '/api/workbench/kernel' || request.headers.origin !== origin || request.headers.host !== new URL(origin).host || wss.clients.size >= MAX_CLIENTS) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const upstream = createConnection(socketPath);
      upstreams.add(upstream);
      let buffered = '';
      upstream.setEncoding('utf8');
      upstream.on('data', (chunk: string) => {
        buffered += chunk;
        if (Buffer.byteLength(buffered) > MAX_PENDING_BYTES || ws.bufferedAmount > MAX_PENDING_BYTES) { ws.close(1009, 'buffer limit'); return; }
        let newline: number;
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const frame = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (frame && ws.readyState === WebSocket.OPEN) ws.send(frame);
        }
      });
      upstream.on('error', () => { if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'kernel unavailable'); });
      upstream.on('close', () => { upstreams.delete(upstream); if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'kernel disconnected'); });
      ws.on('message', (data, binary) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const reject = () => { ws.close(1008, 'invalid request'); upstream.destroy(); };
        if (binary || upstream.destroyed || upstream.writableLength > MAX_PENDING_BYTES) { reject(); return; }
        const raw = data.toString();
        let frame: unknown;
        try { frame = JSON.parse(raw); } catch { reject(); return; }
        if (!allowedFrame(frame)) { reject(); return; }
        upstream.write(`${JSON.stringify(frame)}\n`);
      });
      ws.on('error', () => upstream.destroy());
      ws.on('close', () => upstream.destroy());
    });
  };
  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    for (const ws of wss.clients) ws.terminate();
    for (const upstream of upstreams) upstream.destroy();
    wss.close();
  };
}
