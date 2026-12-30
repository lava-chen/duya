import net from "node:net";
import crypto from "node:crypto";
import { Duplex } from "node:stream";
import { retryProtocolOperation } from "./retry.mjs";
import { isLeaseLostError } from "./safety.mjs";

export { createResourceDiscoveryClient, createVirtualFsClient } from "./fs.mjs";
export { classifyError, retryProtocolOperation } from "./retry.mjs";
export { createTrapBarrier, filterGrantedTools, parkForTraps, queryUnresolvedEffects, recoverEffect } from "./mechanisms.mjs";
export { createDeterministicIdempotencyKey, createTurnTracker, isLeaseLostError, reconcileOnBootstrap } from "./safety.mjs";

/**
 * Connect to `duya-kerneld` using the 3 kernel-injected env vars:
 * `DUYA_KERNEL_SOCKET`, `DUYA_ACTOR_ID`, `DUYA_LEASE_TOKEN`.
 */
export async function connectHarness(overrides = {}) {
  const socketPath = overrides.socketPath ?? process.env.DUYA_KERNEL_SOCKET;
  const actorId = overrides.actorId ?? process.env.DUYA_ACTOR_ID;
  const leaseToken = overrides.leaseToken ?? process.env.DUYA_LEASE_TOKEN;
  const warmToken = process.env.DUYA_WARM_TOKEN;
  if (process.env.DUYA_HARNESS_TRANSPORT === "owned-stdio-v1") {
    if (socketPath || warmToken || !actorId || !leaseToken || process.stdin.isTTY || process.stdout.isTTY) {
      throw new Error("Invalid owned Harness stdio bootstrap");
    }
    // These credentials belong only to this process. Never choose a socket
    // fallback, pass the token on to descendants, or retry after pipe loss.
    delete process.env.DUYA_LEASE_TOKEN;
    delete process.env.DUYA_ACTOR_ID;
    delete process.env.DUYA_HARNESS_TRANSPORT;
    const conn = new HarnessConnection(null, actorId, true);
    await conn._connectAndHello(leaseToken);
    return conn;
  }
  if (process.platform === "win32") {
    throw new Error("Windows Harness requires host-owned stdio; unverified sockets unsupported");
  }
  if (socketPath && warmToken && !actorId && !leaseToken) {
    const template = process.env.DUYA_WARM_TEMPLATE ?? "";
    const conn = new HarnessConnection(socketPath, "");
    await conn._connectWarmAndHello(warmToken, template);
    return conn;
  }
  if (!socketPath || !actorId || !leaseToken) {
    throw new Error("Missing DUYA_KERNEL_SOCKET, DUYA_ACTOR_ID, or DUYA_LEASE_TOKEN");
  }

  const conn = new HarnessConnection(socketPath, actorId);
  await conn._connectAndHello(leaseToken);
  return conn;
}

class HarnessConnection {
  constructor(socketPath, actorId, ownedStdio = false) {
    this._ownedStdio = ownedStdio;
    this._socketPath = socketPath;
    this.actorId = actorId;
    this.epoch = 0;
    this.connectionId = "";
    this.protocolVersion = "1";
    this.serverVersion = "";
    this.negotiatedFeatures = [];
    this._leaseLost = false;
    this._leaseLostListeners = new Set();
    this._callSeq = 0;
    this._pending = new Map();
    this._deltaHandlers = new Map();
    this._abortController = new AbortController();
    this._signalListeners = new Set();
    this._lastControlStateHash = null;
    this._contractSlots = {};
    this._bootstrapMounts = [];
    this._bootstrapWorkspace = null;
    this._bootstrapGrants = [];
    this._hbTimer = null;
    this._buffer = "";
    this._socket = null;
  }

  get abortSignal() {
    return this._abortController.signal;
  }

  get leaseLost() {
    return this._leaseLost;
  }

  resetAbortSignal() {
    this._abortController = new AbortController();
  }

  onSignal(listener) {
    this._signalListeners.add(listener);
    return () => this._signalListeners.delete(listener);
  }

  onLeaseLost(listener) {
    this._leaseLostListeners.add(listener);
    return () => this._leaseLostListeners.delete(listener);
  }

  _markLeaseLost(err) {
    if (this._leaseLost) return;
    this._leaseLost = true;
    if (this._hbTimer) {
      clearInterval(this._hbTimer);
      this._hbTimer = null;
    }
    this._abortController.abort(err);
    for (const listener of this._leaseLostListeners) {
      listener(err);
    }
  }

  async _openSocket() {
    if (this._ownedStdio) {
      this._socket = Duplex.from({ readable: process.stdin, writable: process.stdout });
    } else {
      await new Promise((resolve, reject) => {
        const sock = net.createConnection(this._socketPath, () => resolve());
        sock.once("error", reject);
        this._socket = sock;
      });
    }

    this._socket.setEncoding("utf8");
    this._socket.on("data", (chunk) => this._onData(chunk));
    const lost = (err) => {
      if (this._hbTimer) clearInterval(this._hbTimer);
      if (this._ownedStdio) this._markLeaseLost(err);
      for (const [, p] of this._pending) p.reject(err);
      this._pending.clear();
      this._deltaHandlers.clear();
    };
    this._socket.on("close", () => lost(new Error("kernel transport closed")));
    if (this._ownedStdio) {
      this._socket.on("end", () => lost(new Error("owned kernel stream ended")));
      this._socket.on("error", lost);
    }
  }

  async _helloAndStartHeartbeat(leaseToken) {
    const hello = await this._rawCall("hello", null, {
      actor_id: this.actorId,
      lease_token: leaseToken,
      protocol_version: "1",
      supported_features: ["capability-negotiation-v1"],
    });
    this.epoch = hello.epoch;
    this.connectionId = hello.connection_id;
    this.protocolVersion = hello.protocol_version ?? "1";
    this.serverVersion = hello.server_version ?? "";
    this.negotiatedFeatures = Array.isArray(hello.negotiated_features) ? hello.negotiated_features : [];

    const interval = Math.max(1000, hello.heartbeat_interval_ms ?? 5000);
    this._hbTimer = setInterval(() => {
      this._call("heartbeat", {}).catch((err) => {
        if (isLeaseLostError(err)) this._markLeaseLost(err);
      });
    }, interval);
    this._hbTimer.unref?.();
  }

  async _connectAndHello(leaseToken) {
    await this._openSocket();
    await this._helloAndStartHeartbeat(leaseToken);
  }

  async _connectWarmAndHello(warmToken, template) {
    await this._openSocket();
    const assigned = await this._rawCall("warm.ready", null, {
      template,
      warm_token: warmToken,
      protocol_version: "1",
    });
    // Strip warm credentials once claimed so child processes cannot inherit them.
    delete process.env.DUYA_WARM_TOKEN;
    delete process.env.DUYA_WARM_TEMPLATE;
    if (!assigned?.actor_id || !assigned?.lease_token) {
      throw new Error("warm.ready reply missing actor_id or lease_token");
    }
    this.actorId = assigned.actor_id;
    await this._helloAndStartHeartbeat(assigned.lease_token);
  }

  _onData(chunk) {
    this._buffer += chunk;
    if (this._ownedStdio && Buffer.byteLength(this._buffer) > 4 * 1024 * 1024) {
      this._socket.destroy(new Error("owned Harness frame exceeds limit"));
      return;
    }
    let nl;
    while ((nl = this._buffer.indexOf("\n")) !== -1) {
      const line = this._buffer.slice(0, nl);
      this._buffer = this._buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        if (this._ownedStdio) {
          this._socket.destroy(new Error("malformed owned Harness frame"));
          return;
        }
        continue;
      }
      if (frame.frame === "reply") {
        const pending = this._pending.get(frame.id);
        if (pending) {
          this._pending.delete(frame.id);
          this._deltaHandlers.delete(frame.id);
          if (frame.ok) {
            pending.resolve(frame.result);
          } else {
            const err = new Error(frame.error?.message ?? "kernel error");
            err.code = frame.error?.code;
            err.retryable = frame.error?.retryable;
            err.details = frame.error?.details;
            if (isLeaseLostError(err)) this._markLeaseLost(err);
            pending.reject(err);
          }
        }
      } else if (frame.frame === "push") {
        if (frame.kind === "delta") {
          const handler = this._deltaHandlers.get(frame.call_id);
          if (handler) handler(frame.data, frame.chunk_index);
        } else if (frame.kind === "signal") {
          if (frame.signal === "CANCEL" || frame.signal === "KILL") {
            this._abortController.abort(frame.reason ?? frame.signal);
          }
          for (const cb of this._signalListeners) cb(frame);
        }
      }
    }
  }

  _rawCall(op, epoch, payload, onDelta, explicitId) {
    if (this._ownedStdio && this._leaseLost) return Promise.reject(new Error("owned Harness lease lost"));
    const id = explicitId ?? `c_${++this._callSeq}`;
    if (onDelta) this._deltaHandlers.set(id, onDelta);
    const frame = { frame: "call", id, epoch, op, payload };
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._socket.write(`${JSON.stringify(frame)}\n`, (err) => {
        if (err) {
          this._pending.delete(id);
          this._deltaHandlers.delete(id);
          reject(err);
        }
      });
    });
  }

  _call(op, payload, onDelta, explicitId) {
    return this._rawCall(op, this.epoch, payload, onDelta, explicitId);
  }

  async bootstrap() {
    const res = await this._call("bootstrap", {});
    if (res.checkpoint?.control_state !== undefined) {
      this._lastControlStateHash = hashJson(res.checkpoint.control_state);
    }
    this._contractSlots = res.contract_slots && typeof res.contract_slots === "object"
      ? { ...res.contract_slots }
      : {};
    this._bootstrapMounts = Array.isArray(res.mounts) ? [...res.mounts] : [];
    this._bootstrapWorkspace = res.workspace ?? null;
    this._bootstrapGrants = Array.isArray(res.grants) ? [...res.grants] : [];
    return res;
  }

  async listResources(prefix) {
    const res = await this._call("resources.list", prefix ? { prefix } : {});
    return res.resources;
  }

  async receive({ timeoutMs = 30_000 } = {}) {
    const res = await this._call("receive", { timeout_ms: timeoutMs });
    return res.message ?? null;
  }

  async pollSteer({ limit = 32 } = {}) {
    const res = await this._call("poll_steer", { limit });
    return res.messages ?? [];
  }

  async invoke(resource, action, args, options = {}) {
    const callId = `c_${++this._callSeq}`;
    if (typeof options.onStart === "function") {
      options.onStart(callId);
    }
    const signal = options.signal ?? this.abortSignal;
    let onAbort;
    if (signal) {
      if (signal.aborted) {
        const err = new Error("aborted before invoke");
        err.code = "CANCELLED";
        err.callId = callId;
        throw err;
      }
      onAbort = () => {
        this._call("cancel_call", { target_call_id: callId }).catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const reply = await this._call(
        "invoke",
        {
          resource,
          action,
          args,
          idempotency_key: options.idempotencyKey ?? null,
          side_effect: options.sideEffect ?? null,
          budget_estimate: options.budgetEstimate ?? null,
          stream: Boolean(options.stream),
          on_trap: options.onTrap ?? "wait",
          timeout_ms: options.timeoutMs ?? null,
        },
        options.onDelta,
        callId,
      );
      return { ...reply, call_id: callId };
    } catch (err) {
      if (err && typeof err === "object" && !("callId" in err)) {
        err.callId = callId;
      }
      throw err;
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async resolveEffect(input) {
    const res = await this._call("resolve_effect", {
      idempotency_key: input.idempotencyKey,
      resolution: input.resolution,
      evidence: input.evidence ?? null,
      result: input.result ?? null,
      actual_usage: input.actualUsage ?? null,
    });
    return res.effect;
  }

  _prepareControlState(controlState) {
    if (controlState === undefined) return null;
    const h = hashJson(controlState);
    if (h === this._lastControlStateHash) return null; // SDK dirty-check elides unchanged state
    return { value: controlState, hash: h };
  }

  async commit(input) {
    const cs = this._prepareControlState(input.controlState);
    const res = await this._call("commit", {
      expected_checkpoint_seq: input.expectedCheckpointSeq,
      control_state: cs ? cs.value : null,
      append_entries: input.appendEntries ?? [],
      head_entry_id: input.headEntryId === undefined ? null : input.headEntryId,
      base_entry_id: input.baseEntryId === undefined ? null : input.baseEntryId,
      acked_seqs: input.ackedSeqs ?? [],
      events: input.events ?? [],
      terminal: Boolean(input.terminal),
      ...(input.terminalResult !== undefined ? { terminal_result: input.terminalResult } : {}),
    });
    if (cs) this._lastControlStateHash = cs.hash;
    return res;
  }

  async exit({ expectedCheckpointSeq, reason }) {
    return this._call("exit", { expected_checkpoint_seq: expectedCheckpointSeq, reason });
  }

  _parkPayload(input, controlState) {
    return {
      expected_checkpoint_seq: input.expectedCheckpointSeq,
      control_state: controlState ? controlState.value : null,
      append_entries: input.appendEntries ?? [],
      head_entry_id: input.headEntryId ?? null,
      base_entry_id: input.baseEntryId ?? null,
      acked_seqs: input.ackedSeqs ?? [],
      wake_at_ms: input.wakeAtMs ?? null,
      wait_traps: input.waitTraps ?? null,
      reason: input.reason ?? null,
    };
  }

  async park(input) {
    const cs = this._prepareControlState(input.controlState);
    const res = await this._call("park", this._parkPayload(input, cs));
    if (cs) this._lastControlStateHash = cs.hash;
    return res;
  }

  _replayActorRequest(invoke, input, retry) {
    if (!retry) return invoke(input);
    const request = structuredClone(input);
    return retryProtocolOperation(
      () => invoke(request),
      { idempotencyKey: request.idempotency_key },
      { ...retry, signal: retry.signal ?? this.abortSignal },
    );
  }

  contracts = {
    list: () => ({ ...this._contractSlots }),
    get: (slot) => this._contractSlots[slot] ?? null,
    invoke: async (slot, action, args, options = {}) => {
      const binding = this._contractSlots[slot];
      if (!binding) {
        throw makeHarnessError(`Contract slot "${slot}" is not bound`, "CAPABILITY_DENIED");
      }
      if (binding.kind === "harness" || !binding.resource) {
        throw makeHarnessError(
          `Contract slot "${slot}" is not a callable resource/service contract`,
          "INVALID_ARGUMENT",
        );
      }
      const allowed = binding.authority?.allowed_actions;
      if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(action)) {
        throw makeHarnessError(
          `Action "${action}" exceeds contract slot "${slot}" allowed_actions ceiling`,
          "CAPABILITY_DENIED",
        );
      }
      return this.invoke(binding.resource, action, args, options);
    },
  };

  actors = {
    spawn: (input, retry) => this._replayActorRequest(request => this.spawn(request), input, retry),
    delegate: async (slot, input = {}, retry) => {
      const binding = this._contractSlots[slot];
      if (!binding) {
        throw makeHarnessError(`Contract slot "${slot}" is not bound`, "CAPABILITY_DENIED");
      }
      if (binding.kind !== "harness" || !binding.harness_template) {
        throw makeHarnessError(
          `Contract slot "${slot}" is not a harness delegation target`,
          "INVALID_ARGUMENT",
        );
      }
      const effectiveReadOnly = Boolean(
        input.readOnlyWorkspace || binding.authority?.read_only_workspace,
      );
      const mounts = input.mounts ?? deriveDelegatedMounts(
        this._bootstrapWorkspace,
        this._bootstrapMounts,
        effectiveReadOnly,
      );
      const parentGrants = input.grants === undefined
        ? (this._bootstrapGrants.length > 0 ? this._bootstrapGrants : await this.actors.capabilities())
        : [];
      const grants = input.grants ?? deriveDelegatedGrants(
        parentGrants,
        this.actorId,
        binding.authority?.max_grants,
        input.includeReceiptGrant !== false,
      );
      const supervision = input.supervision ?? {
        on_parent_terminate: "cascade_kill",
        on_parent_cancel: "propagate_cancel",
        on_child_failure: "notify_parent",
      };
      const idempotencyKey = input.idempotencyKey ?? `delegate:${slot}:${crypto.randomUUID()}`;
      const request = {
        slot,
        harness_template: binding.harness_template,
        mounts,
        grants,
        ...(input.securityProfile !== undefined ? { security_profile: input.securityProfile } : {}),
        budget: input.budget ?? null,
        ...(input.budgetRatioBps !== undefined ? { budget_ratio_bps: input.budgetRatioBps } : {}),
        supervision,
        metadata: input.metadata ?? { slot, capability: binding.resolved_capability },
        initial_message: input.initialMessage ?? null,
        idempotency_key: idempotencyKey,
      };
      const reply = await this.actors.spawn(request, retry);
      return {
        ...reply,
        slot,
        harness_template: binding.harness_template,
        capability: binding.resolved_capability,
      };
    },
    send: (input, retry) => this._replayActorRequest(request => this.send(request), input, retry),
    entries: input => this._call("actors.child_entries", input),
    wait: async ({ childActorIds, mode, correlationId, messageCorrelations, park }) => {
      const cs = this._prepareControlState(park.controlState);
      const res = await this._call("actors.wait_children", {
        barrier: { child_actor_ids: [...childActorIds], mode, correlation_id: correlationId,
          ...(messageCorrelations ? { message_correlations: messageCorrelations } : {}) },
        park: this._parkPayload(park, cs),
      });
      if (cs) this._lastControlStateHash = cs.hash;
      return res;
    },
    list: async (opts = {}, retry) => {
      const list = () => this._call("actors.list_children", opts);
      const res = await (retry ? retryProtocolOperation(list, "read", retry) : list());
      return res.actors;
    },
    cancel: (input) => this._call("actors.cancel_child", input),
    capabilities: async (retry) => {
      const list = () => this._call("actors.capabilities_self", {});
      const res = await (retry ? retryProtocolOperation(list, "read", retry) : list());
      return res.grants;
    },
  };

  async emit(input) {
    return this._call("emit", {
      topic: input.topic,
      correlation_id: input.correlationId ?? null,
      coalesce: Boolean(input.coalesce),
      payload: input.payload ?? null,
    });
  }

  async readProcessJob(jobId, afterSeq) {
    return this._call("process.jobs.read_self", { job_id: jobId, ...(afterSeq === undefined ? {} : { after_seq: afterSeq }) });
  }

  async cancelProcessJob(jobId) {
    return this._call("process.jobs.cancel_self", { job_id: jobId });
  }

  async cancelTraps(trapIds) {
    const res = await this._call("cancel_traps", {
      trap_ids: Array.isArray(trapIds) ? trapIds : [],
    });
    return res.cancelled_trap_ids ?? [];
  }

  async scheduleAlarm(input) {
    return this._call("alarm.schedule", {
      key: input.key,
      trigger: input.trigger,
      payload: input.payload ?? null,
    });
  }

  async cancelAlarm(key) {
    const res = await this._call("alarm.cancel", { key });
    return Boolean(res.cancelled);
  }

  async listAlarms() {
    const res = await this._call("alarm.list", {});
    return res.alarms ?? [];
  }

  async spawn(input) {
    return this._call("spawn", input);
  }

  async send(input) {
    return this._call("send", input);
  }

  async close() {
    if (this._hbTimer) {
      clearInterval(this._hbTimer);
      this._hbTimer = null;
    }
    this._socket?.end();
    if (this._ownedStdio) process.stdin.pause();
  }
}

function makeHarnessError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function deriveDelegatedMounts(workspace, mounts, readOnly) {
  if (workspace && Array.isArray(workspace.roots) && workspace.roots.length > 0) {
    return workspace.roots.map((root) => ({
      from_parent_path: root.path,
      virtual_path: root.path,
      mode: readOnly ? "read_only" : root.mode,
    }));
  }
  if (Array.isArray(mounts) && mounts.length > 0) {
    return mounts.map((mount) => ({
      from_parent_path: mount.virtual_path,
      virtual_path: mount.virtual_path,
      mode: readOnly ? "read_only" : mount.mode,
    }));
  }
  return [];
}

function patternCovers(parentPattern, childPattern) {
  if (parentPattern === "*" || parentPattern === childPattern) return true;
  if (parentPattern.endsWith("/*")) {
    const prefix = parentPattern.slice(0, -1);
    return childPattern.startsWith(prefix);
  }
  return false;
}

function actionMatches(allowedActions, action) {
  return allowedActions.includes("*") || allowedActions.includes(action);
}

function intersectActions(parentActions, ceilingActions) {
  if (ceilingActions.includes("*")) return [...parentActions];
  if (parentActions.includes("*")) return [...ceilingActions];
  return ceilingActions.filter((action) => parentActions.includes(action));
}

function deriveDelegatedGrants(parentGrants, parentActorId, maxGrants, includeReceiptGrant) {
  const now = Date.now();
  const active = parentGrants.filter(
    (grant) =>
      grant.policy !== "deny" &&
      grant.revoked_at_ms === null &&
      (grant.expires_at_ms === null || grant.expires_at_ms > now),
  );
  const derived = [];

  if (Array.isArray(maxGrants)) {
    for (const rule of maxGrants) {
      for (const parent of active) {
        const resourcePattern = patternCovers(parent.resource_pattern, rule.resource_pattern)
          ? rule.resource_pattern
          : patternCovers(rule.resource_pattern, parent.resource_pattern)
            ? parent.resource_pattern
            : null;
        if (!resourcePattern) continue;
        const actions = intersectActions(parent.actions, rule.actions);
        if (actions.length === 0) continue;
        derived.push({
          resource_pattern: resourcePattern,
          actions,
          policy: parent.policy,
          constraints: parent.constraints,
          expires_at_ms: parent.expires_at_ms,
        });
      }
    }
  } else {
    for (const parent of active) {
      if (parent.resource_pattern === "/actors" || parent.resource_pattern.startsWith("/actors/")) {
        continue;
      }
      derived.push({
        resource_pattern: parent.resource_pattern,
        actions: [...parent.actions],
        policy: parent.policy,
        constraints: parent.constraints,
        expires_at_ms: parent.expires_at_ms,
      });
    }
  }

  if (includeReceiptGrant && parentActorId && !parentActorId.includes("/")) {
    const receiptResource = `/actors/${parentActorId}`;
    const alreadyCovered = derived.some(
      (grant) =>
        grant.resource_pattern === receiptResource &&
        actionMatches(grant.actions, "send") &&
        grant.policy === "allow",
    );
    if (!alreadyCovered) {
      const receiptParent = active.find(
        (parent) =>
          patternCovers(parent.resource_pattern, receiptResource) &&
          actionMatches(parent.actions, "send"),
      );
      if (receiptParent) {
        derived.push({
          resource_pattern: receiptResource,
          actions: ["send"],
          policy: receiptParent.policy,
          constraints: receiptParent.constraints,
          expires_at_ms: receiptParent.expires_at_ms,
        });
      }
    }
  }

  return derived;
}

function hashJson(v) {
  return crypto.createHash("sha256").update(JSON.stringify(v)).digest("hex");
}
