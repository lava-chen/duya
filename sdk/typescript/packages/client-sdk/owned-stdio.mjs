// Node-only owner preflight transport. The caller must own the anonymous
// stdio handles of the native helper it spawned from the trusted install.
// This does not authenticate a caller-supplied executable or activate Windows
// product capabilities; it never opens a path, pipe name or network endpoint.

import { KernelClient } from "./ws.mjs";

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_IN_FLIGHT = 16;
const MAX_IN_FLIGHT_BYTES = 8 * 1024 * 1024;
const CALL_DEADLINE_MS = 25_000;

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
        const pending = frame?.frame === "reply" && this.pending.get(frame.id);
        if (!pending || typeof frame.ok !== "boolean" ||
            (frame.ok && frame.error != null) ||
            (!frame.ok && (frame.error == null || frame.result != null))) {
          throw new Error("Invalid correlated owner receipt");
        }
        clearTimeout(pending.timer);
        this.pending.delete(frame.id);
        this.pendingBytes -= pending.bytes;
        this.onFrame(frame);
      }
      start = stop;
    }
  }

  async send(frame) {
    if (this.closed || !this.child.stdin.writable) throw new Error("Owner connection closed");
    if (frame?.frame !== "call" || typeof frame.id !== "string" || this.pending.has(frame.id)) {
      throw new Error("Invalid or duplicate owner call");
    }
    const bytes = Buffer.from(JSON.stringify(frame) + "\n", "utf8");
    if (bytes.length > MAX_FRAME_BYTES || this.pending.size >= MAX_IN_FLIGHT ||
        this.pendingBytes + bytes.length > MAX_IN_FLIGHT_BYTES) {
      throw new Error("Owner transport admission limit");
    }
    const timer = setTimeout(() => this.fail(), CALL_DEADLINE_MS);
    this.pending.set(frame.id, { bytes: bytes.length, timer });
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
