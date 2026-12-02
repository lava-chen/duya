import type { JsonRpcMessage } from "../schema/protocol.js";
import type { McpTransport, McpTransportHandlers } from "./types.js";

/**
 * Paired in-memory MCP transport for deterministic tests and in-process Host plugins.
 */
export class InMemoryTransport implements McpTransport {
  readonly type = "in-memory" as const;
  private peer: InMemoryTransport | null = null;
  private handlers: McpTransportHandlers | null = null;
  private closed = false;
  private started = false;
  private readonly queued: JsonRpcMessage[] = [];

  /** @internal */
  attachPeer(peer: InMemoryTransport): void {
    this.peer = peer;
  }

  async start(handlers: McpTransportHandlers): Promise<void> {
    if (this.closed) {
      throw new Error("InMemoryTransport is already closed");
    }
    this.handlers = handlers;
    this.started = true;
    while (this.queued.length > 0 && !this.closed) {
      const msg = this.queued.shift()!;
      queueMicrotask(() => {
        if (!this.closed) this.handlers?.onMessage(msg);
      });
    }
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (this.closed) {
      throw new Error("InMemoryTransport is closed");
    }
    if (!this.peer || this.peer.closed) {
      throw new Error("InMemoryTransport peer is closed");
    }
    // Deep-clone over JSON to enforce wire-fidelity and catch non-serializable payloads early.
    const cloned = JSON.parse(JSON.stringify(message)) as JsonRpcMessage;
    this.peer.receive(cloned);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const peer = this.peer;
    const handlers = this.handlers;
    this.handlers = null;
    handlers?.onClose("closed");
    if (peer && !peer.closed) {
      peer.closed = true;
      const peerHandlers = peer.handlers;
      peer.handlers = null;
      peerHandlers?.onClose("peer_closed");
    }
  }

  private receive(message: JsonRpcMessage): void {
    if (this.closed) return;
    if (!this.started || !this.handlers) {
      this.queued.push(message);
      return;
    }
    queueMicrotask(() => {
      if (!this.closed) this.handlers?.onMessage(message);
    });
  }
}

export function createInMemoryTransportPair(): [InMemoryTransport, InMemoryTransport] {
  const client = new InMemoryTransport();
  const server = new InMemoryTransport();
  client.attachPeer(server);
  server.attachPeer(client);
  return [client, server];
}
