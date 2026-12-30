// The Main process owns the native helper and renderer generation. The
// renderer receives neither a raw pipe address nor authority to mount actors.
// Windows product activation is still gated; this controller only exposes
// the health preflight until other operations have independently passed.

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { connectOwnedStdioPreflight } from "@duya-ai/client-sdk";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { JsonValue, WireFrame } from "@duya-ai/protocol";
import type { NativeOwnerEndpoint } from "../shared/ipc-contract";

type NativeHealthClient = Pick<KernelClient, "health" | "close">;
type Bound = { owner: object; session: string; client: NativeHealthClient; pending: Set<string> };
const MAX_PENDING = 8;

export function createWindowsOwnerIpcController() {
  let active: Bound | undefined;
  let binding: { owner: object; client: NativeHealthClient } | undefined;
  function revoke() {
    const previous = active, pending = binding;
    active = undefined;
    binding = undefined;
    previous?.client.close();
    pending?.client.close();
  }
  function current(owner: object, token: unknown) {
    if (!active || owner !== active.owner || token !== active.session) throw new Error("Native owner session unavailable");
    return active;
  }
  return {
    // Main-only: caller must supply the actual process-paired native SDK
    // client after validating its installed launch and receipt. No renderer
    // method creates or selects this client. This is not a ready product endpoint.
    async bindPreflight(owner: object, client: NativeHealthClient): Promise<NativeOwnerEndpoint> {
      revoke();
      const pending = { owner, client };
      binding = pending;
      try {
        const health = await client.health();
        if (binding !== pending) throw new Error("Native owner binding revoked");
        if (!health.version || health.protocol_version !== "1" ||
            !Array.isArray(health.capabilities) || health.capabilities.length !== 0) {
          throw new Error("Invalid Windows owner preflight receipt");
        }
        const session = randomUUID();
        binding = undefined;
        active = { owner, session, client, pending: new Set() };
        return { transport: "owner-ipc", mode: "embedded", ownerSession: session };
      } catch (error) {
        if (binding === pending) revoke();
        throw error;
      }
    },
    async exchange(owner: object, token: unknown, input: unknown): Promise<WireFrame> {
      const bound = current(owner, token);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid native owner frame");
      const frame = input as Record<string, unknown>;
      // Only bounded primitive ids/ops and an empty health payload are allowed.
      if (frame.frame !== "call" || frame.epoch !== null ||
          typeof frame.id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(frame.id) ||
          typeof frame.op !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(frame.op)) {
        throw new Error("Invalid native owner frame");
      }
      const id = frame.id;
      if (frame.op !== "kernel.health") {
        return { frame: "reply", id, ok: false, result: null, error: {
          code: "CAPABILITY_DENIED", message: "Windows owner preflight is health only", retryable: false, details: null,
        } };
      }
      if (!frame.payload || typeof frame.payload !== "object" || Array.isArray(frame.payload) ||
          Object.keys(frame.payload).length !== 0 || Object.keys(frame).length !== 5) {
        throw new Error("Invalid native owner health payload");
      }
      if (bound.pending.has(id) || bound.pending.size >= MAX_PENDING) throw new Error("Native owner admission limit");
      bound.pending.add(id);
      try {
        const health = await bound.client.health();
        // Navigation, shutdown or restart must revoke the original generation,
        // including a call which completed after the renderer was replaced.
        if (current(owner, token) !== bound) throw new Error("Native owner generation revoked");
        if (!Array.isArray(health.capabilities) || health.capabilities.length !== 0) {
          revoke();
          throw new Error("Unexpected Windows preflight capabilities");
        }
        return { frame: "reply", id, ok: true, result: health as unknown as JsonValue, error: null };
      } finally { bound.pending.delete(id); }
    },
    close(owner: object, token: unknown) { current(owner, token); revoke(); },
    ownerChanged(owner: object) { if (active?.owner === owner || binding?.owner === owner) revoke(); },
    revoke,
  };
}

/** Main-only diagnostic launcher for a new isolated state root. Its caller
 * supplies the verified bundled executable; publisher/retained package path
 * trust remains a separate product gate. No renderer can invoke this method. */
export async function launchWindowsOwnerPreflight(executable: string, freshState: string) {
  const ordinaryLocal = (path: string) => isAbsolute(path) && /^[A-Za-z]:[\\/]/.test(path) &&
    !path.split(/[\\/]/).includes("..");
  if (process.platform !== "win32" || !ordinaryLocal(executable) || !ordinaryLocal(freshState)) {
    throw new Error("Windows native owner preflight requires absolute local paths");
  }
  // Diagnostic child does not need provider credentials, proxy variables,
  // Desktop connector secrets, or PATH binary resolution.
  const keep = new Set(["systemroot", "windir", "temp", "tmp", "userprofile", "localappdata", "appdata"]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.has(key.toLowerCase())));
  const child = spawn(executable, ["windows-owner-stdio-preflight", "--data-dir", freshState], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  // Never include daemon stderr or user configuration in renderer replies.
  child.stderr.resume();
  try { return await connectOwnedStdioPreflight(child); }
  catch (error) { child.kill(); throw error; }
}
