import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { ResourceDescriptor } from "@duya-ai/protocol";
import type { InfrastructureServiceFactory } from "@duya/plugin/node";

export type LocalHostInfrastructureFactory = (
  context: { client: KernelClient; dataDir: string; socketPath: string },
  signal: AbortSignal,
) => Promise<{ close(): Promise<void> }>;

export const DESKTOP_PROVIDER_PREFIX = "/ext/desktop/";

export interface EnsureDesktopProviderOptions {
  readonly client: KernelClient;
  readonly dataDir: string;
  readonly socketPath?: string;
  readonly perceptionSocketPath?: string;
  readonly binaryPath?: string;
  readonly backend?: "auto" | "mock";
  readonly extraArgs?: readonly string[];
  readonly disconnectWithOwner?: boolean;
  readonly startupTimeoutMs?: number;
}

export interface DesktopProviderHandle {
  readonly prefix: string;
  readonly socketPath: string;
  readonly perceptionSocketPath: string;
  readonly pid: number;
  readonly descriptors: readonly ResourceDescriptor[];
  killForTest(): void;
  stop(): Promise<void>;
}

export function resolveDesktopProviderBinary(overridePath?: string): string {
  if (overridePath) return overridePath;
  if (process.env.DUYA_DESKTOP_PROVIDER_BIN) {
    return process.env.DUYA_DESKTOP_PROVIDER_BIN;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const exe = process.platform === "win32" ? "duya-live-desktopd.exe" : "duya-live-desktopd";
  const candidates = [
    path.resolve(here, "../../../../agents/live/native/desktop-provider/target/debug", exe),
    path.resolve(here, "../../../../agents/live/native/desktop-provider/target/release", exe),
    path.resolve(process.cwd(), "agents/live/native/desktop-provider/target/debug", exe),
    path.resolve(process.cwd(), "agents/live/native/desktop-provider/target/release", exe),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return exe;
}

export function queryProviderDescriptors(
  socketPath: string,
  timeoutMs = 2000,
): Promise<ResourceDescriptor[]> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`Timed out querying provider.list from ${socketPath}`));
    }, timeoutMs);

    const finish = (err: Error | null, descriptors?: ResourceDescriptor[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(descriptors ?? []);
    };

    socket.setEncoding("utf8");
    socket.once("error", (err) => finish(err));
    socket.once("connect", () => {
      const frame = {
        frame: "call",
        id: "list_1",
        epoch: null,
        op: "provider.list",
        payload: {},
      };
      socket.write(`${JSON.stringify(frame)}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      try {
        const parsed = JSON.parse(line) as {
          ok?: boolean;
          result?: { descriptors?: ResourceDescriptor[] };
          error?: { message?: string };
        };
        if (!parsed.ok) {
          finish(new Error(parsed.error?.message ?? "provider.list failed"));
          return;
        }
        finish(null, parsed.result?.descriptors ?? []);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

function stopStaleDesktopProvider(metaPath: string): void {
  try {
    if (!fs.existsSync(metaPath)) return;
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { pid?: number };
    if (typeof raw.pid === "number" && raw.pid !== process.pid) {
      try {
        process.kill(raw.pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    fs.rmSync(metaPath, { force: true });
  } catch {
    // Ignore stale cleanup failure.
  }
}

async function waitForProviderReady(
  socketPath: string,
  child: ChildProcess,
  getEarlyError: () => Error | null,
  timeoutMs: number,
): Promise<ResourceDescriptor[]> {
  const deadline = Date.now() + timeoutMs;
  let pollMs = 10;
  while (Date.now() < deadline) {
    const early = getEarlyError();
    if (early) throw early;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`duya-live-desktopd exited before becoming ready (code=${child.exitCode})`);
    }
    if (fs.existsSync(socketPath)) {
      try {
        return await queryProviderDescriptors(socketPath, 500);
      } catch {
        // Socket exists but listener is still binding.
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
    pollMs = Math.min(pollMs * 2, 50);
  }
  throw new Error(`Timed out waiting for desktop provider socket at ${socketPath}`);
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      resolve();
    }, 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Spawns `duya-live-desktopd`, verifies `provider.list`, registers `/ext/desktop/`
 * on the local Kernel, and manages clean unmount + process reclamation.
 */
export async function ensureDesktopProvider(
  options: EnsureDesktopProviderOptions,
): Promise<DesktopProviderHandle> {
  fs.mkdirSync(options.dataDir, { recursive: true });
  const socketPath = options.socketPath ?? path.join(options.dataDir, "desktop-provider.sock");
  const perceptionSocketPath =
    options.perceptionSocketPath ?? path.join(options.dataDir, "desktop-perception.sock");
  const metaPath = path.join(options.dataDir, "desktop-provider.json");

  await options.client.resources.unregisterProvider(DESKTOP_PROVIDER_PREFIX).catch(() => {});
  stopStaleDesktopProvider(metaPath);
  for (const sock of [socketPath, perceptionSocketPath]) {
    try {
      fs.rmSync(sock, { force: true });
    } catch {
      // Ignore missing socket.
    }
  }

  const bin = resolveDesktopProviderBinary(options.binaryPath);
  const args = [
    "--socket",
    socketPath,
    "--perception-socket",
    perceptionSocketPath,
    "--backend",
    options.backend ?? "auto",
    ...(options.extraArgs ?? []),
  ];

  const child = spawn(bin, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderrTail = "";
  let earlyError: Error | null = null;
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });
  child.once("error", (err) => {
    earlyError = new Error(`Failed to spawn duya-live-desktopd (${bin}): ${err.message}`, {
      cause: err,
    });
  });
  child.once("exit", (code, signal) => {
    if (!earlyError && code !== 0) {
      earlyError = new Error(
        `duya-live-desktopd exited (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail}` : ""}`,
      );
    }
  });

  let descriptors: ResourceDescriptor[];
  try {
    descriptors = await waitForProviderReady(
      socketPath,
      child,
      () => earlyError,
      options.startupTimeoutMs ?? 5000,
    );
  } catch (err) {
    await terminateChild(child);
    throw err;
  }

  const pid = child.pid ?? 0;
  fs.writeFileSync(metaPath, JSON.stringify({ pid, socketPath }), "utf8");

  try {
    await options.client.resources.registerProvider({
      prefix: DESKTOP_PROVIDER_PREFIX,
      endpoint: { type: "unix_socket", path: socketPath },
      descriptors,
      disconnect_with_owner: options.disconnectWithOwner ?? true,
    });
  } catch (err) {
    await terminateChild(child);
    fs.rmSync(metaPath, { force: true });
    fs.rmSync(socketPath, { force: true });
    throw err;
  }

  let stopped = false;
  return {
    prefix: DESKTOP_PROVIDER_PREFIX,
    socketPath,
    perceptionSocketPath,
    pid,
    descriptors,
    killForTest() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await options.client.resources.unregisterProvider(DESKTOP_PROVIDER_PREFIX).catch(() => {});
      await terminateChild(child);
      fs.rmSync(metaPath, { force: true });
      fs.rmSync(socketPath, { force: true });
      fs.rmSync(perceptionSocketPath, { force: true });
    },
  };
}

/**
 * Adapts `ensureDesktopProvider` to `ensureLocalHost({ infrastructure })` so
 * Desktop/CLI hosts can activate `/ext/desktop/` as a managed plugin service.
 */
export function createDesktopProviderInfrastructureFactory(
  opts: Omit<EnsureDesktopProviderOptions, "client" | "dataDir"> = {},
): LocalHostInfrastructureFactory {
  return async ({ client, dataDir }, signal) => {
    const handle = await ensureDesktopProvider({
      ...opts,
      client,
      dataDir,
    });
    const onAbort = () => {
      void handle.stop();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    return {
      async close() {
        signal.removeEventListener("abort", onAbort);
        await handle.stop();
      },
    } satisfies Awaited<ReturnType<InfrastructureServiceFactory>>;
  };
}
