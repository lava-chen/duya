/** Browser-safe WebSocket client for `duya-kerneld` (`--ws-listen`). */
export async function connectWsClient(wsUrl, options = {}) {
  const transport = new WsTransport(wsUrl, options.token);
  const client = new KernelClient(transport);
  await client._connect();
  return client;
}

class WsTransport {
  constructor(wsUrl, token) {
    this._wsUrl = wsUrl;
    this._token = token;
    this._ws = null;
  }

  async connect(onFrame, onClose) {
    const WebSocketCtor = globalThis.WebSocket;
    if (!WebSocketCtor) {
      throw new Error("global WebSocket is unavailable in this runtime");
    }
    await new Promise((resolve, reject) => {
      const ws = this._token
        ? new WebSocketCtor(this._wsUrl, ["duya.v1", `duya.auth.${this._token}`])
        : new WebSocketCtor(this._wsUrl);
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

export class KernelClient {
  constructor(transport) {
    this._transport = transport;
    this._callSeq = 0;
    this._pending = new Map();
    this._watchHandlers = new Map();
    this._deltaHandlers = new Set();
    this._ephemeralHandlers = new Set();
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
      } else if (frame.kind === "ephemeral") {
        for (const cb of this._ephemeralHandlers) cb(frame);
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
    entries: (req) => this.call("actors.entries", req),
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
    grants: (actorId) => this.call("resources.grants", { actor_id: actorId }),
    setGrantPolicies: (actorId, policies) =>
      this.call("resources.set_grant_policies", { actor_id: actorId, policies }),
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
    watch: async (req, { onEvent, onDelta, onEphemeral } = {}) => {
      if (onDelta) this._deltaHandlers.add(onDelta);
      if (onEphemeral) this._ephemeralHandlers.add(onEphemeral);
      const { subscription_id } = await this.call("journal.watch", req);
      if (onEvent) this._watchHandlers.set(subscription_id, onEvent);
      return {
        subscriptionId: subscription_id,
        unwatch: async () => {
          this._watchHandlers.delete(subscription_id);
          if (onDelta) this._deltaHandlers.delete(onDelta);
          if (onEphemeral) this._ephemeralHandlers.delete(onEphemeral);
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
