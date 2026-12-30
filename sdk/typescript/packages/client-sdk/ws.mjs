import { actorBudget, approveTrap, denyTrap } from "./observe.mjs";

export { actorBudget, approveTrap, denyTrap, observeActor, readActorSnapshot } from "./observe.mjs";
export { observeActorTree } from "./tree.mjs";

/**
 * Construct the browser-safe client over a host-provided transport. The host
 * must establish peer identity and authorization; this factory grants none.
 */
export async function connectWireTransport(transport) {
  if (!transport || typeof transport.connect !== "function" ||
      typeof transport.send !== "function" || typeof transport.close !== "function") {
    throw new Error("Invalid Kernel wire transport");
  }
  const client = new KernelClient(transport);
  await client._connect();
  return client;
}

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
        ws.removeEventListener("close", onEarlyClose);
        resolve();
      };
      const onErr = (ev) => {
        ws.removeEventListener("open", onOpen);
        reject(new Error(`WebSocket connection failed: ${ev?.message ?? "error"}`));
      };
      const onEarlyClose = () => reject(new Error("WebSocket closed while connecting"));
      ws.addEventListener("close", onEarlyClose, { once: true });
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
    this._startingWatches = 0;
    this._earlyJournal = new Map();
    this._closeHandlers = new Set();
    this._deltaHandlers = new Set();
    this._ephemeralHandlers = new Set();
  }

  async _connect() {
    await this._transport.connect(
      (frame) => this._onFrame(frame),
      () => {
        for (const [, p] of this._pending) p.reject(new Error("client connection closed"));
        this._pending.clear();
        this._watchHandlers.clear();
        this._earlyJournal.clear();
        this._deltaHandlers.clear();
        this._ephemeralHandlers.clear();
        for (const cb of this._closeHandlers) cb();
        this._closeHandlers.clear();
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
          err.retryable = frame.error?.retryable;
          pending.reject(err);
        }
      }
    } else if (frame.frame === "push") {
      if (frame.kind === "journal_event") {
        const cb = this._watchHandlers.get(frame.subscription_id);
        if (cb) cb(frame.event);
        else if (this._startingWatches > 0) {
          const queued = this._earlyJournal.get(frame.subscription_id) ?? [];
          queued.push(frame.event);
          this._earlyJournal.set(frame.subscription_id, queued);
        }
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
    register: (name, spec, options = undefined) =>
      this.call("harnesses.register", {
        name,
        spec,
        ...(options?.contractSlots ? { contract_slots: options.contractSlots } : {}),
      }),
    unregister: (name) => this.call("harnesses.unregister", { name }),
  };

  actors = {
    spawn: (req) => this.call("actors.spawn", req),
    fork: (req) => this.call("actors.fork", req),
    rewind: (req) => this.call("actors.rewind", req),
    get: (actorId) => this.call("actors.get", { actor_id: actorId }),
    entries: (req) => this.call("actors.entries", req),
    list: (opts = {}) => this.call("actors.list", opts),
    signal: (actorId, signal, reason = null) =>
      this.call("actors.signal", { actor_id: actorId, signal, reason }),
    cancel: (actorId, reason) => this.actors.signal(actorId, "CANCEL", reason),
    kill: (actorId, reason) => this.actors.signal(actorId, "KILL", reason),
    budget: async (actorId) => actorBudget((await this.actors.get(actorId)).actor),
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

  workspaceAuto = {
    prepareApply: (req) => this.call("workspace.auto.prepare_apply", req),
    consumeApply: (req) => this.call("workspace.auto.consume_apply", req),
  };

  traps = {
    list: (actorId = null, status = null) =>
      this.call("traps.list", {
        ...(actorId ? { actor_id: actorId } : {}),
        ...(status ? { status } : {}),
      }),
    resolve: (req) => this.call("traps.resolve", req),
    approve: (trapId, opts) => approveTrap(this, trapId, opts),
    deny: (trapId, opts) => denyTrap(this, trapId, opts),
  };

  journal = {
    watch: async (req, { onEvent, onDelta, onEphemeral } = {}) => {
      // Exact actor watches must not receive best-effort deltas from another
      // active watch on the same owner connection. Descendant watches retain
      // the existing host-authorized behavior.
      const matches = event => req.include_children || event.actor_id === req.actor_id;
      const delta = onDelta && (event => { if (matches(event)) onDelta(event); });
      const ephemeral = onEphemeral && (event => { if (matches(event)) onEphemeral(event); });
      if (delta) this._deltaHandlers.add(delta);
      if (ephemeral) this._ephemeralHandlers.add(ephemeral);
      const dispose = () => {
        if (delta) this._deltaHandlers.delete(delta);
        if (ephemeral) this._ephemeralHandlers.delete(ephemeral);
      };
      this._startingWatches++;
      let subscriptionId;
      try {
        const { subscription_id } = await this.call("journal.watch", req);
        subscriptionId = subscription_id;
        if (onEvent) {
          const cursors = new Map([[req.actor_id, req.from_seq ?? 0]]);
          const deliver = event => {
            if (event.seq <= (cursors.get(event.actor_id) ?? 0)) return;
            cursors.set(event.actor_id, event.seq);
            onEvent(event);
          };
          this._watchHandlers.set(subscription_id, deliver);
          for (const event of this._earlyJournal.get(subscription_id) ?? []) deliver(event);
          this._earlyJournal.delete(subscription_id);
        }
        let active = true;
        return {
          subscriptionId: subscription_id,
          unwatch: async () => {
            if (!active) return;
            active = false;
            this._watchHandlers.delete(subscription_id);
            dispose();
            await this.call("journal.unwatch", { subscription_id });
          },
        };
      } catch (error) {
        dispose();
        if (subscriptionId) {
          this._watchHandlers.delete(subscriptionId);
          this._earlyJournal.delete(subscriptionId);
          void this.call("journal.unwatch", { subscription_id: subscriptionId }).catch(() => {});
        }
        throw error;
      } finally {
        this._startingWatches--;
        if (this._startingWatches === 0) this._earlyJournal.clear();
      }
    },
  };

  onClose(listener) {
    this._closeHandlers.add(listener);
    return () => this._closeHandlers.delete(listener);
  }

  health() {
    return this.call("kernel.health", {});
  }

  close() {
    this._transport.close();
  }
}
