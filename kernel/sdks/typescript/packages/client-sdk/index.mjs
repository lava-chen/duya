import net from "node:net";

/** Connect to `duya-kerneld` control plane over a Unix domain socket. */
export async function connectClient(socketPath) {
  const transport = new UdsTransport(socketPath);
  const client = new KernelClient(transport);
  await client._connect();
  return client;
}

/** Connect to `duya-kerneld` control plane over a WebSocket endpoint (`--ws-listen`). */
export async function connectWsClient(wsUrl) {
  const transport = new WsTransport(wsUrl);
  const client = new KernelClient(transport);
  await client._connect();
  return client;
}

class UdsTransport {
  constructor(socketPath) {
    this._socketPath = socketPath;
    this._socket = null;
    this._buffer = "";
  }

  async connect(onFrame, onClose) {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection(this._socketPath, () => resolve());
      sock.once("error", reject);
      this._socket = sock;
    });
    this._socket.setEncoding("utf8");
    this._socket.on("data", (chunk) => {
      this._buffer += chunk;
      let nl;
      while ((nl = this._buffer.indexOf("\n")) !== -1) {
        const line = this._buffer.slice(0, nl);
        this._buffer = this._buffer.slice(nl + 1);
        if (!line.trim()) continue;
        try {
          onFrame(JSON.parse(line));
        } catch {
          // Ignore malformed lines
        }
      }
    });
    this._socket.on("close", () => onClose());
  }

  send(frame) {
    return new Promise((resolve, reject) => {
      this._socket.write(`${JSON.stringify(frame)}\n`, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  close() {
    this._socket?.end();
  }
}

class WsTransport {
  constructor(wsUrl) {
    this._wsUrl = wsUrl;
    this._ws = null;
  }

  async connect(onFrame, onClose) {
    const WebSocketCtor = globalThis.WebSocket;
    if (!WebSocketCtor) {
      throw new Error("global WebSocket is unavailable in this runtime");
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocketCtor(this._wsUrl);
      this._ws = ws;
      const onOpen = () => {
        ws.removeEventListener("error", onErr);
        resolve();
      };
      const onErr = (ev) => {
        ws.removeEventListener("open", onOpen);
        reject(new Error(`WebSocket connection failed: ${ev?.message ?? "error"}`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onErr, { once: true });
      ws.addEventListener("message", (ev) => {
        const text = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
        if (!text.trim()) return;
        try {
          onFrame(JSON.parse(text));
        } catch {
          // Ignore malformed frames
        }
      });
      ws.addEventListener("close", () => onClose());
    });
  }

  async send(frame) {
    if (!this._ws || this._ws.readyState !== 1) {
      throw new Error("WebSocket is not open");
    }
    this._ws.send(JSON.stringify(frame));
  }

  close() {
    this._ws?.close();
  }
}

class KernelClient {
  constructor(transport) {
    this._transport = transport;
    this._callSeq = 0;
    this._pending = new Map();
    this._watchHandlers = new Map();
    this._deltaHandlers = new Set();
  }

  async _connect() {
    await this._transport.connect(
      (frame) => this._onFrame(frame),
      () => {
        for (const [, p] of this._pending) p.reject(new Error("client connection closed"));
        this._pending.clear();
      },
    );
  }

  _onFrame(frame) {
    if (frame.frame === "reply") {
      const pending = this._pending.get(frame.id);
      if (pending) {
        this._pending.delete(frame.id);
        if (frame.ok) pending.resolve(frame.result);
        else {
          const err = new Error(frame.error?.message ?? "kernel error");
          err.code = frame.error?.code;
          err.details = frame.error?.details;
          pending.reject(err);
        }
      }
    } else if (frame.frame === "push") {
      if (frame.kind === "journal_event") {
        const cb = this._watchHandlers.get(frame.subscription_id);
        if (cb) cb(frame.event);
      } else if (frame.kind === "delta") {
        for (const cb of this._deltaHandlers) cb(frame);
      }
    }
  }

  call(op, payload = {}) {
    const id = `cl_${++this._callSeq}`;
    const frame = { frame: "call", id, epoch: null, op, payload };
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._transport.send(frame).catch((err) => {
        this._pending.delete(id);
        reject(err);
      });
    });
  }

  harnesses = {
    register: (name, spec) => this.call("harnesses.register", { name, spec }),
    unregister: (name) => this.call("harnesses.unregister", { name }),
  };

  actors = {
    spawn: (req) => this.call("actors.spawn", req),
    fork: (req) => this.call("actors.fork", req),
    get: (actorId) => this.call("actors.get", { actor_id: actorId }),
    list: (opts = {}) => this.call("actors.list", opts),
    signal: (actorId, signal, reason = null) =>
      this.call("actors.signal", { actor_id: actorId, signal, reason }),
  };

  channels = {
    send: (req) => this.call("channels.send", req),
  };

  resources = {
    registerProvider: (req) => this.call("resources.register_provider", req),
    unregisterProvider: (prefix) => this.call("resources.unregister_provider", { prefix }),
    list: (prefix = null) => this.call("resources.list", prefix ? { prefix } : {}),
    grant: (actorId, grant) => this.call("resources.grant", { actor_id: actorId, grant }),
    revoke: (actorId, grantId) =>
      this.call("resources.revoke", { actor_id: actorId, grant_id: grantId }),
  };

  secrets = {
    set: (name, value, allowedTargets) =>
      this.call("secrets.set", { name, value, allowed_targets: allowedTargets }),
    delete: (name) => this.call("secrets.delete", { name }),
  };

  effects = {
    list: (actorId, status = null) =>
      this.call("effects.list", { actor_id: actorId, ...(status ? { status } : {}) }),
    resolve: (req) => this.call("effects.resolve", req),
  };

  traps = {
    list: (actorId = null, status = null) =>
      this.call("traps.list", {
        ...(actorId ? { actor_id: actorId } : {}),
        ...(status ? { status } : {}),
      }),
    resolve: (req) => this.call("traps.resolve", req),
  };

  journal = {
    watch: async (req, { onEvent, onDelta } = {}) => {
      if (onDelta) this._deltaHandlers.add(onDelta);
      const { subscription_id } = await this.call("journal.watch", req);
      if (onEvent) this._watchHandlers.set(subscription_id, onEvent);
      return {
        subscriptionId: subscription_id,
        unwatch: async () => {
          this._watchHandlers.delete(subscription_id);
          if (onDelta) this._deltaHandlers.delete(onDelta);
          await this.call("journal.unwatch", { subscription_id });
        },
      };
    },
  };

  health() {
    return this.call("kernel.health", {});
  }

  close() {
    this._transport.close();
  }
}
