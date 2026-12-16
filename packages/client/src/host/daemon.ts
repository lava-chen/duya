import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient, type KernelHealthReply } from "@duya-ai/client-sdk";

export interface EnsureKernelDaemonOptions {
  dataDir: string;
  socketPath?: string;
  wsListen?: string;
  sandbox?: "enforce" | "best-effort" | "disabled";
  durability?: "full" | "normal";
  logLevel?: string;
  ephemeral?: boolean;
  startupTimeoutMs?: number;
}

export interface KernelDaemonHandle {
  readonly socketPath: string;
  readonly spawned: boolean;
  stop(): Promise<void>;
}

export function resolveKerneldBinary(): string {
  if (process.env.DUYA_KERNELD_BIN) {
    return process.env.DUYA_KERNELD_BIN;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../../kernel/target/debug/duya-kerneld"),
    path.resolve(here, "../../../../kernel/target/release/duya-kerneld"),
    path.resolve(process.cwd(), "kernel/target/debug/duya-kerneld"),
    path.resolve(process.cwd(), "kernel/target/release/duya-kerneld"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "duya-kerneld";
}

const requiredKernelCapabilities = ["environment-first-v1", "grant-policy-update-v1", "network-policy-v1"];

async function probeKernel(socketPath: string): Promise<boolean> {
  if (!fs.existsSync(socketPath)) return false;

  let health: KernelHealthReply;
  try {
    const client = await connectClient(socketPath);
    try {
      health = await client.health();
    } finally {
      client.close();
    }
  } catch {
    return false;
  }

  if (health.protocol_version !== "1" ||
      !Array.isArray(health.capabilities) ||
      !requiredKernelCapabilities.every((capability) => health.capabilities.includes(capability))) {
    throw new Error(`The Duya Kernel at ${socketPath} is incompatible with this client. Restart it and try again.`);
  }
  return true;
}

export async function ensureKernelDaemon(
  options: EnsureKernelDaemonOptions,
): Promise<KernelDaemonHandle> {
  fs.mkdirSync(options.dataDir, { recursive: true });
  const socketPath = options.socketPath ?? path.join(options.dataDir, "kernel.sock");

  if (await probeKernel(socketPath)) {
    return {
      socketPath,
      spawned: false,
      async stop() {},
    };
  }

  const bin = resolveKerneldBinary();
  const args = [
    "serve",
    "--data-dir",
    options.dataDir,
    "--socket",
    socketPath,
    "--sandbox",
    options.sandbox ?? "best-effort",
    "--durability",
    options.durability ?? "full",
    "--log-level",
    options.logLevel ?? "warn",
  ];
  const ephemeral = Boolean(options.ephemeral);
  const shareWithDesktop = !ephemeral && !options.wsListen;
  if (options.wsListen) {
    args.push("--ws-listen", options.wsListen);
  } else if (shareWithDesktop) {
    args.push("--ws-listen", "127.0.0.1:0", "--ws-token-stdin");
  }
  const child = spawn(bin, args, {
    detached: !ephemeral,
    stdio: shareWithDesktop ? ["pipe", "ignore", "ignore"] : ephemeral ? ["ignore", "ignore", "pipe"] : "ignore",
  });
  if (shareWithDesktop) {
    child.stdin?.on("error", () => { /* The health check reports startup failure. */ });
    child.stdin?.end(randomBytes(32).toString("hex"));
  }
  let earlyExitError: Error | null = null;
  child.once("error", (error: NodeJS.ErrnoException) => {
    const hint = error.code === "ENOENT"
      ? " Set DUYA_KERNELD_BIN to an installed duya-kerneld, or reinstall the self-contained Duya CLI package."
      : "";
    earlyExitError = new Error(`Could not start duya-kerneld (${bin}): ${error.message}.${hint}`, { cause: error });
  });
  let stderrTail = "";
  if (ephemeral && child.stderr) {
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });
  }
  child.once("exit", (code, signal) => {
    earlyExitError = new Error(
      `duya-kerneld exited early (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail}` : ""}`,
    );
  });
  if (!ephemeral) {
    child.unref();
  }

  const deadline = Date.now() + (options.startupTimeoutMs ?? 8000);
  // Probe fast local starts early, then bound polling on slower machines.
  let pollMs = 4;
  while (Date.now() < deadline) {
    if (earlyExitError) throw earlyExitError;
    if (await probeKernel(socketPath)) {
      return {
        socketPath,
        spawned: true,
        async stop() {
          if (!ephemeral) return;
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                if (child.exitCode === null) child.kill("SIGKILL");
                resolve();
              }, 2000);
              child.once("exit", () => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        },
      };
    }
    await new Promise((r) => setTimeout(r, pollMs));
    pollMs = Math.min(pollMs * 2, 40);
  }

  if (ephemeral && child.exitCode === null) child.kill("SIGKILL");
  throw new Error(`Timed out waiting for duya-kerneld at ${socketPath}`);
}
