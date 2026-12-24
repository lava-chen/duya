// Browser-safe protocol. The transport contains no Kernel credentials or platform API.
export const APP_PROTOCOL = "duya.app/v1";

function isRecord(value) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}
function isName(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_.-]{0,79}$/.test(value);
}
function isCursor(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function json(value) {
  let remaining = 4096;
  const seen = new Set();
  function check(v, depth) {
    if (--remaining < 0 || depth > 16) return false;
    if (v === null || typeof v === "boolean") return true;
    if (typeof v === "string") { remaining -= v.length; return remaining >= 0; }
    if (typeof v === "number") return Number.isFinite(v);
    if (typeof v !== "object" || seen.has(v) || (!Array.isArray(v) && !isRecord(v))) return false;
    if (Array.isArray(v) && (v.length > remaining || Object.keys(v).length !== v.length)) return false;
    seen.add(v);
    for (const [k, data] of Object.entries(v)) {
      remaining -= k.length;
      if (!check(data, depth + 1)) return false;
    }
    seen.delete(v);
    return true;
  }
  if (!check(value, 0)) throw new Error("Invalid or oversized app data");
  return value;
}

/** Trusted side only. Supply a Host-issued adapter; never accept one from a frame. */
export function bindAppPort(port, adapter) {
  const owned = new Set();
  const provisional = new Map();
  function dispose(session) {
    // Cleanup failure does not restore authority or permit another admission.
    void Promise.resolve().then(() => adapter.disposeUndelivered(session)).catch(() => {});
  }
  function forget(session) {
    const timeout = provisional.get(session);
    if (timeout === undefined) return false;
    clearTimeout(timeout);
    provisional.delete(session);
    return true;
  }
  let closed = false, inFlight = false;
  async function accept({data}) {
    if (closed || !isRecord(data) || data.protocol !== APP_PROTOCOL || !isCursor(data.id)) return;
    const {id, method} = data;
    const reply = message => { if (!closed) port.postMessage({protocol: APP_PROTOCOL, id, ...message}); };
    if (inFlight) return reply({error: "App port is busy"});
    inFlight = true;
    try {
      if (method === "create") {
        if (owned.size + provisional.size >= 8) throw new Error("Session limit");
        const session = await adapter.create();
        if (typeof session !== "string" || !session || session.length > 128 || owned.has(session) || provisional.has(session)) {
          throw new Error("Invalid Actor identity");
        }
        if (closed) { dispose(session); return; }
        provisional.set(session, setTimeout(() => {
          if (forget(session)) dispose(session);
        }, 15_000));
        try { return reply({value: session}); }
        catch (error) { if (forget(session)) dispose(session); throw error; }
      }
      if (method === "accept" && typeof data.session === "string" && forget(data.session)) {
        owned.add(data.session);
        return reply({value: null});
      }
      if (typeof data.session !== "string" || !owned.has(data.session)) throw new Error("Unknown session");
      if (method === "send") {
        if (!isName(data.command)) throw new Error("Invalid command");
        await adapter.send(data.session, data.command, json(data.data));
        return reply({value: null});
      }
      if (method === "poll" && isCursor(data.after)) {
        const result = await adapter.poll(data.session, data.after);
        if (!isCursor(result.next) || result.next < data.after || !Array.isArray(result.events) || result.events.length > 32) {
          throw new Error("Invalid event page");
        }
        return reply({value: {next: result.next, events: result.events.map(event => {
          if (!isName(event.name)) throw new Error("Invalid event");
          return {name: event.name, data: json(event.data)};
        })}});
      }
      throw new Error("Invalid operation");
    } catch {
      try { reply({error: method === "send" ? "App command outcome not confirmed; do not retry automatically" : "App request rejected"}); }
      catch { /* No view remains to report the outcome. */ }
    } finally {
      inFlight = false;
    }
  }
  port.addEventListener("message", accept);
  port.start();
  return () => {
    closed = true;
    owned.clear();
    for (const session of provisional.keys()) if (forget(session)) dispose(session);
    port.removeEventListener("message", accept);
  };
}

/** View side. The caller owns the MessagePort and supplies an explicit cursor. */
export function createAppClient(port) {
  let serial = 0, closed = false;
  const pending = new Map();
  function receive({data}) {
    if (data?.protocol !== APP_PROTOCOL || !pending.has(data.id)) return;
    const waiter = pending.get(data.id);
    pending.delete(data.id);
    clearTimeout(waiter.timeout);
    if (data.error) waiter.reject(new Error(data.error));
    else waiter.resolve(data.value);
  }
  port.addEventListener("message", receive);
  port.start();
  function call(method, args = {}) {
    if (closed || pending.size) return Promise.reject(new Error("App port is closed or busy"));
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error("App request timed out; outcome not confirmed"));
      }, 15_000);
      pending.set(id, {resolve, reject, timeout});
      try { port.postMessage({protocol: APP_PROTOCOL, id, method, ...args}); }
      catch (error) { pending.delete(id); clearTimeout(timeout); reject(error); }
    });
  }
  return {
    async create() {
      const session = await call("create");
      await call("accept", {session});
      return session;
    },
    send: (session, command, data) => call("send", {session, command, data}),
    poll: (session, after = 0) => call("poll", {session, after}),
    close() {
      closed = true;
      port.removeEventListener("message", receive);
      for (const item of pending.values()) {
        clearTimeout(item.timeout);
        item.reject(new Error("App port closed"));
      }
      pending.clear();
    },
  };
}

/** Checks immutable approved artifact identity and the exact Host-delivered HTML bytes. */
export async function verifyAppViewBinding(binding, observed, pluginId, html) {
  if (typeof html !== "string" || html.length > 2_097_152 ||
      !binding || !observed || typeof pluginId !== "string" || !pluginId ||
      binding.pluginId !== pluginId || typeof binding.version !== "string" || !binding.version ||
      !/^sha256-[a-f0-9]{64}$/.test(binding.artifactIntegrity) ||
      !/^[a-f0-9]{64}$/.test(binding.htmlSha256)) return false;
  for (const field of ["pluginId", "version", "artifactIntegrity", "htmlSha256"]) {
    if (binding[field] !== observed[field]) return false;
  }
  const bytes = new TextEncoder().encode(html);
  if (bytes.length > 2_097_152) return false;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") === binding.htmlSha256;
}
