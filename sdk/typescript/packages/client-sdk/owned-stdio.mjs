// Node-only owner preflight transport. The caller must own the anonymous
// stdio handles of the native helper it spawned from the trusted install.
// This does not authenticate a caller-supplied executable or activate Windows
// product capabilities; it never opens a path, pipe name or network endpoint.

import { KernelClient } from "./ws.mjs";

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_IN_FLIGHT = 16;
const MAX_IN_FLIGHT_BYTES = 8 * 1024 * 1024;
const CALL_DEADLINE_MS = 25_000;
const MAX_WATCHES = 16;
const MAX_IDS = 65536;
const validId = value => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

/** Development-only: connect to the native Windows owner stdio preflight. */
export async function connectOwnedStdioPreflight(child) {
  const client = new KernelClient(new OwnedStdioTransport(child));
  await client._connect();
  return client;
}

class OwnedStdioTransport {
  constructor(child) {
    if (!child?.stdin?.writable || !child?.stdout?.readable ||
        typeof child.once !== "function" || typeof child.kill !== "function") {
      throw new Error("Expected the owned native helper's piped stdin/stdout");
    }
    this.child = child;
    this.pending = new Map();
    this.seen = new Set();
    this.watches = new Map();
    this.pendingBytes = 0;
    this.parts = [];
    this.bytes = 0;
    this.closed = false;
    this.decoder = new TextDecoder("utf-8", { fatal: true });
  }

  async connect(onFrame, onClose) {
    this.onFrame = onFrame;
    this.onClose = onClose;
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      throw new Error("Owner helper has already exited");
    }
    this.child.once("error", () => this.fail());
    this.child.once("exit", () => this.close());
    this.child.stdout.once("error", () => this.fail());
    this.child.stdout.once("end", () => this.close());
    this.child.stdin.once("error", () => this.fail());
    this.child.stdout.on("data", chunk => {
      if (this.closed) return;
      try {
        this.accept(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      } catch {
        // Never ignore malformed, oversized or mismatched receipts and never
        // reconnect/retry after a possible request write.
        this.fail();
      }
    });
  }

  accept(chunk) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const stop = end < 0 ? chunk.length : end + 1;
      const part = chunk.subarray(start, stop);
      this.bytes += part.length;
      if (this.bytes > MAX_FRAME_BYTES) throw new Error("Oversized owner receipt");
      this.parts.push(part);
      if (end >= 0) {
        const line = Buffer.concat(this.parts, this.bytes);
        this.parts = [];
        this.bytes = 0;
        const frame = JSON.parse(this.decoder.decode(line));
        if (frame?.frame === "push") {
          if (frame.kind === "journal_event") {
            const watch = this.watches.get(frame.subscription_id);
            if (!watch || frame.event?.actor_id !== watch.actorId ||
                !Number.isSafeInteger(frame.event?.seq) || frame.event.seq < 0) {
              throw new Error("Unbound owner journal push");
            }
          } else if (frame.kind === "delta" || frame.kind === "ephemeral") {
            if (![...this.watches.values()].some(w => w.actorId === frame.actor_id && w.ephemeral)) {
              throw new Error("Unbound owner ephemeral push");
            }
          } else {
            throw new Error("Unsupported owner push");
          }
          this.onFrame(frame);
        } else {
          const pending = frame?.frame === "reply" && this.pending.get(frame.id);
          if (!pending || typeof frame.ok !== "boolean" ||
              (frame.ok && frame.error != null) ||
              (!frame.ok && (frame.error == null || frame.result != null))) {
            throw new Error("Invalid correlated owner receipt");
          }
          if (frame.ok && pending.watch) {
            const sid = frame.result?.subscription_id;
            if (!validId(sid) || this.watches.has(sid)) throw new Error("Invalid owner watch receipt");
            this.watches.set(sid, pending.watch);
          } else if (frame.ok && pending.unwatch) {
            this.watches.delete(pending.unwatch);
          }
          clearTimeout(pending.timer);
          this.pending.delete(frame.id);
          this.pendingBytes -= pending.bytes;
          this.onFrame(frame);
        }
      }
      start = stop;
    }
  }

  async send(frame) {
    if (this.closed || !this.child.stdin.writable) throw new Error("Owner connection closed");
    if (frame?.frame !== "call" || frame.epoch != null || !validId(frame.id) ||
        this.seen.has(frame.id) || this.seen.size >= MAX_IDS) {
      throw new Error("Invalid or duplicate owner call");
    }
    let watch, unwatch;
    if (frame.op === "journal.watch") {
      const req = frame.payload;
      const pendingWatches = [...this.pending.values()].filter(p => p.watch).map(p => p.watch);
      if (!validId(req?.actor_id) || req?.include_children ||
          this.watches.size + pendingWatches.length >= MAX_WATCHES ||
          [...this.watches.values(), ...pendingWatches].some(w => w.actorId === req.actor_id)) {
        throw new Error("Only bounded exact actor watches are admitted");
      }
      watch = { actorId: req.actor_id, ephemeral: Boolean(req.include_ephemeral) };
    } else if (frame.op === "journal.unwatch") {
      unwatch = frame.payload?.subscription_id;
      if (!this.watches.has(unwatch) || [...this.pending.values()].some(p => p.unwatch === unwatch)) {
        throw new Error("Invalid owner unwatch");
      }
    }
    const bytes = Buffer.from(JSON.stringify(frame) + "\n", "utf8");
    if (bytes.length > MAX_FRAME_BYTES || this.pending.size >= MAX_IN_FLIGHT ||
        this.pendingBytes + bytes.length > MAX_IN_FLIGHT_BYTES) {
      throw new Error("Owner transport admission limit");
    }
    const scopedPreparation=["windows.harness.inspect","windows.harness.install","windows.session.review","windows.session.create","windows.session.resume"].includes(frame.op);
    const timer = setTimeout(() => this.fail(), scopedPreparation?65_000:CALL_DEADLINE_MS);
    this.seen.add(frame.id);
    this.pending.set(frame.id, { bytes: bytes.length, timer, watch, unwatch });
    this.pendingBytes += bytes.length;
    try {
      await new Promise((resolve, reject) => this.child.stdin.write(bytes, error => error ? reject(error) : resolve()));
    } catch (error) {
      this.fail();
      throw error;
    }
  }

  fail() {
    if (this.closed) return;
    this.close();
    // This ChildProcess is owned by our caller; never kill a process by name.
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    this.seen.clear();
    this.watches.clear();
    this.pendingBytes = 0;
    this.parts = [];
    this.bytes = 0;
    this.onClose?.();
    this.child.stdin.end();
    // EOF normally lets both the native helper and its retained child exit.
    // A broken helper cannot keep an unowned session alive indefinitely.
    const timer = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    }, 3000);
    timer.unref();
    this.child.once("close", () => clearTimeout(timer));
  }
}
