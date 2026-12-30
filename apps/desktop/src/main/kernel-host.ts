import { linuxOwnedAppControl, ownedLinuxAppLauncher } from "./linux-app-control";
import type { Duplex } from "node:stream";
import type { JsonValue } from "@duya-ai/protocol";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KernelEndpoint } from "../shared/ipc-contract";
import { createWindowsOwnerIpcController } from "./windows-owner-ipc";

function probeSocket(path: string): Promise<"healthy" | "absent" | "uncertain"> {
  return new Promise(resolve => {
    let line = "";
    const socket = createConnection(path);
    const finish = (state: "healthy" | "absent" | "uncertain") => { resolve(state); socket.destroy(); };
    socket.setTimeout(700, () => finish("uncertain"));
    socket.once("connect", () => socket.write('{"frame":"call","id":"desktop-health","epoch":null,"op":"kernel.health","payload":{}}\n'));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "absent" : "uncertain"));
    socket.once("end", () => finish("uncertain"));
    socket.on("data", buffer => {
      line += buffer.toString("utf8");
      if (line.length > 8192) return finish("uncertain");
      const end = line.indexOf("\n");
      if (end < 0) return;
      try {
        const reply = JSON.parse(line.slice(0, end));
        finish(reply.frame === "reply" && reply.id === "desktop-health" && reply.ok === true && typeof reply.result?.version === "string"
          ? "healthy" : "uncertain");
      } catch { finish("uncertain"); }
    });
  });
}

function localEndpoint(root: string, socket: string): KernelEndpoint | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(join(root, "kernel-endpoint.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return;
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) return;
    const info = JSON.parse(readFileSync(fd, "utf8"));
    const socketStat = lstatSync(socket, { bigint: true });
    if (!socketStat.isSocket() || (process.getuid && socketStat.uid !== BigInt(stat.uid)) ||
        info.version !== 1 || info.socketDevice !== String(socketStat.dev) || info.socketInode !== String(socketStat.ino) ||
        typeof info.wsUrl !== "string" || typeof info.token !== "string" || !/^[0-9a-f]{64}$/i.test(info.token)) return;
    const url = new URL(info.wsUrl);
    if (url.protocol !== "ws:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || !url.port ||
        url.username || url.password || url.search || url.hash || url.pathname !== "/") return;
    // It is not Desktop-owned for restart purposes, but the verified local
    // socket and descriptor identify the same host used by connector IPC.
    return { wsUrl: url.href, token: info.token, mode: "external", localConnectorHost: true };
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

type AppKernelProofOptIn = { readonly expectedExecutableSha256: string; readonly privateLinuxAppControl?: true };
type LiveOwnedAppProbe = {
  readonly running: ChildProcess;
  readonly kernelEpoch: string;
  readonly socketPath: string;
  readonly socketIdentity: string;
  readonly executableIdentity: string;
};

function ownedKernelSocketIdentity(path: string): string {
  const socket = lstatSync(path, { bigint: true });
  const uid = process.getuid?.();
  if (!socket.isSocket() || uid === undefined || socket.uid !== BigInt(uid)) throw new Error("Unverified local socket");
  return `${socket.dev}:${socket.ino}`;
}

function ownedKernelImage(running: ChildProcess, expectedHash?: string): string {
  if (process.platform !== "linux" || !running.pid || running.exitCode !== null || running.signalCode !== null) {
    throw new Error("No live Linux child");
  }
  // The kernel-owned /proc link identifies the child process's loaded image,
  // not the launch path (which could have been replaced since spawn).
  const fd = openSync(`/proc/${running.pid}/exe`, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size === 0n || before.size > 64n * 1024n * 1024n) {
      throw new Error("Unsupported Kernel image");
    }
    const identity = `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}`;
    if (expectedHash !== undefined) {
      const sha = createHash("sha256");
      const bytes = Buffer.alloc(64 * 1024);
      let offset = 0;
      const size = Number(before.size);
      while (offset < size) {
        const n = readSync(fd, bytes, 0, Math.min(bytes.length, size - offset), offset);
        if (!n) throw new Error("Short Kernel image read");
        sha.update(bytes.subarray(0, n));
        offset += n;
      }
      if (sha.digest("hex") !== expectedHash) throw new Error("Unexpected Kernel executable digest");
      const after = fstatSync(fd, { bigint: true });
      if (identity !== `${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}`) {
        throw new Error("Kernel image changed while verifying");
      }
    }
    return identity;
  } finally { closeSync(fd); }
}

export type OwnedAppKernelControlProbe =
  | { readonly available: false; readonly reason: "APP_CONTROL_NOT_OPTED_IN" | "NO_VERIFIED_OWNED_KERNEL" }
  | { readonly available: false; readonly reason: "NO_PRIVATE_PINNED_LAUNCH_PROTOCOL"; readonly kernelEpoch: string };

export function createKernelHost(executable: string, appKernelProof?: AppKernelProofOptIn) {
  // Main owns the native renderer session generation. Never create one in
  // response to an arbitrary renderer invocation or a socket name.
  const windowsOwner = createWindowsOwnerIpcController();
  let ownedAppProbe: LiveOwnedAppProbe | undefined;
  let appControl: ReturnType<typeof linuxOwnedAppControl> | undefined;
  const enablePrivate = process.platform === "linux" && appKernelProof?.privateLinuxAppControl === true &&
    /^[a-f0-9]{64}$/.test(appKernelProof.expectedExecutableSha256);
  const root = process.env.DUYA_DATA_ROOT?.trim() || process.env.DUYA_DATA_DIR?.trim() || join(homedir(), ".duya");
  let child: ChildProcess | undefined;
  let pending: Promise<KernelEndpoint> | undefined;
  let discovery: Promise<KernelEndpoint> | undefined;
  let stopTask: Promise<void> | undefined;
  let scopedWindowsStop:(()=>Promise<void>)|undefined;

  function external(): KernelEndpoint | undefined {
    const url = process.env.DUYA_KERNEL_WS_URL, token = process.env.DUYA_KERNEL_WS_TOKEN;
    if (!url) return undefined;
    const parsed = new URL(url);
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname);
    if ((parsed.protocol !== "wss:" && !(parsed.protocol === "ws:" && loopback)) ||
        parsed.username || parsed.password || parsed.search || parsed.hash || !/^[a-fA-F0-9]{64}$/.test(token ?? "")) {
      throw new Error("Use a protected local WS or remote WSS Kernel endpoint and a 64-hex token.");
    }
    return { wsUrl: parsed.href, token: token!, mode: "external" };
  }

  async function start(): Promise<KernelEndpoint> {
    const connected = external();
    if (connected) return connected;
    // Preserve the explicit product gate; never probe a Unix socket or
    // silently launch a localhost WS daemon on native Windows.
    if (process.platform === "win32") {
      throw new Error("Windows local Kernel is not activated; native owner preflight only");
    }
    if (pending) return pending;

    const socket = process.env.DUYA_KERNEL_SOCKET?.trim() || join(root, "kernel.sock");
    const health = await probeSocket(socket);
    if (health === "healthy") {
      // A CLI process may finish binding its protected WebSocket just after UDS becomes ready.
      for (let attempt = 0; attempt < 8; attempt++) {
        const endpoint = localEndpoint(root, socket);
        if (endpoint) return endpoint;
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      throw new Error("A local Kernel is running without a discoverable protected WebSocket. It was left running. Restart it with the updated Duya CLI when safe, or configure its protected endpoint in Settings.");
    }
    if (health === "uncertain") throw new Error("The local Kernel socket could not be verified. Desktop did not replace it.");
    if (!existsSync(executable)) throw new Error("Kernel binary not found. Set DUYA_KERNEL_BIN or configure a protected external Kernel.");
    mkdirSync(root, { mode: 0o700, recursive: true });
    // kerneld owns the data-directory lock and verifies a stale socket before removing it.
    const token = randomBytes(32).toString("hex");
    const env = { ...process.env };
    delete env.DUYA_KERNEL_WS_TOKEN;
    // Connector OAuth configuration belongs to Desktop Main, not to the Kernel or its children.
    delete env.DUYA_GITHUB_MCP_CLIENT_ID;
    delete env.DUYA_GITHUB_MCP_CLIENT_SECRET;

    const running = spawn(executable, ["serve", "--data-dir", root, "--socket", socket, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin",
      ...(enablePrivate ? ["--internal-app-control"] : [])], {
      env,
      stdio: enablePrivate ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child = running;
    const inherited = enablePrivate ? running.stdio[3] : undefined;
    const channel = inherited ? linuxOwnedAppControl(inherited as Duplex) : undefined;
    appControl = channel;
    running.stdin?.on("error", () => {});
    running.stdin?.end(token);
    running.stderr?.resume();
    pending = new Promise<KernelEndpoint>((resolve, reject) => {
      let output = "";
      const timeout = setTimeout(() => {
        reject(new Error("Kernel did not announce its protected endpoint."));
        if (process.platform === "win32") running.kill();
        else running.kill("SIGINT");
      }, 20_000);
      const onData = (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-4096);
        const found = /(?:^|\n)DUYA_WS_READY=127\.0\.0\.1:(\d+)\r?\n/.exec(output);
        if (!found) return;
        clearTimeout(timeout);
        if (appKernelProof && process.platform === "linux" && child === running && !stopTask &&
            /^[a-f0-9]{64}$/.test(appKernelProof.expectedExecutableSha256)) {
          try {
            ownedAppProbe = { running, kernelEpoch: randomUUID(), socketPath: socket,
              executableIdentity: ownedKernelImage(running, appKernelProof.expectedExecutableSha256),
              socketIdentity: ownedKernelSocketIdentity(socket) };
          } catch { ownedAppProbe = undefined; }
        }
        running.stdout?.off("data", onData);
        running.stdout?.resume();
        resolve({ wsUrl: `ws://127.0.0.1:${found[1]}/`, token, mode: "embedded", localConnectorHost: true });
      };
      running.stdout?.on("data", onData);
      running.once("error", () => reject(new Error("Could not start the Kernel binary.")));
      running.once("close", () => {
        clearTimeout(timeout);
        channel?.close();
        if (appControl === channel) appControl = undefined;
        if (child === running) { child = undefined; pending = undefined; ownedAppProbe = undefined; }
        reject(new Error("Kernel stopped before its protected endpoint was ready."));
      });
    });
    return pending;
  }

  function stop(): Promise<void> {
    windowsOwner.revoke();
    const scopedStop=scopedWindowsStop?.();
    ownedAppProbe = undefined;
    appControl?.close();
    appControl = undefined;
    if (stopTask) return scopedStop?Promise.all([scopedStop,stopTask]).then(()=>{}):stopTask;
    const running = child;
    if (!running) return scopedStop??Promise.resolve();
    stopTask = new Promise<void>(resolve => {
      const trace = process.env.DUYA_TEST_TRACE_SHUTDOWN === "1";
      const snapshot = (phase: string) => {
        if (trace) process.stderr.write(
          `DUYA_TEST_SHUTDOWN kernel-child ${phase} pid=${running.pid ?? "unknown"} exit=${running.exitCode ?? "none"} signal=${running.signalCode ?? "none"} stdoutEnded=${running.stdout?.readableEnded ?? "n/a"} stderrEnded=${running.stderr?.readableEnded ?? "n/a"}\n`);
      };
      const onExit = () => snapshot("exit");
      if (trace) { snapshot("start"); running.once("exit", onExit); }
      const timeout = setTimeout(() => {
        const sent = process.platform === "win32" ? running.kill() : running.kill("SIGKILL");
        snapshot(sent ? "fallback-sent" : "fallback-no-child");
      }, 3000);
      running.once("close", () => {
        if (trace) running.off("exit", onExit);
        snapshot("close");
        clearTimeout(timeout); stopTask = undefined; resolve();
      });
      if (process.platform === "win32") running.kill();
      else running.kill("SIGINT");
    });
    return scopedStop?Promise.all([scopedStop,stopTask]).then(()=>{}):stopTask;
  }

  async function getEndpoint() {
    if (stopTask) await stopTask;
    if (!discovery) discovery = start().finally(() => { discovery = undefined; });
    return discovery;
  }

  function inspectOwnedAppKernelControl(): OwnedAppKernelControlProbe {
    // Main-only observation, never starts or takes over a daemon, and never
    // returns a generic transport credential. No private versioned Kernel App
    // capability exists in this build. Do not reinterpret generic WS/UDS RPC
    // or the stdin bootstrap token as that missing capability.
    if (!appKernelProof) return { available: false, reason: "APP_CONTROL_NOT_OPTED_IN" };
    const owned = ownedAppProbe;
    if (owned && child === owned.running && !stopTask &&
        !process.env.DUYA_KERNEL_WS_URL && owned.socketPath === (process.env.DUYA_KERNEL_SOCKET?.trim() || join(root, "kernel.sock"))) {
      try {
        if (ownedKernelImage(owned.running) === owned.executableIdentity &&
            ownedKernelSocketIdentity(owned.socketPath) === owned.socketIdentity) {
          return { available: false, reason: "NO_PRIVATE_PINNED_LAUNCH_PROTOCOL", kernelEpoch: owned.kernelEpoch };
        }
      } catch { /* broken identity revokes this generation */ }
    }
    ownedAppProbe = undefined;
    return { available: false, reason: "NO_VERIFIED_OWNED_KERNEL" };
  }

  function getOwnedAppChannel() {
    if (!appControl?.getEpoch()) return undefined;
    const proof = inspectOwnedAppKernelControl();
    if (proof.reason !== "NO_PRIVATE_PINNED_LAUNCH_PROTOCOL") {
      appControl.close();
      appControl = undefined;
      return undefined;
    }
    return appControl;
  }

  return {
    getEndpoint,
    windowsOwner,
    registerScopedWindowsStop(stop:()=>Promise<void>){scopedWindowsStop=stop;},
    verifiedAppLauncher: enablePrivate ? ownedLinuxAppLauncher(getOwnedAppChannel) : undefined,
    localAppKernelEpoch() { return getOwnedAppChannel()?.getEpoch(); },
    async sendOwnedAppActor(actorId: string, command: string, data: JsonValue) {
      const channel = getOwnedAppChannel();
      if (!channel || (await channel.request({ op: "send", actorId, command, data })).actorId !== actorId) {
        throw new Error("Private App command not acknowledged.");
      }
    },
    async pollOwnedAppActor(actorId: string, after: number) {
      const result = await getOwnedAppChannel()?.request({ op: "poll", actorId, after });
      if (!result?.page || result.actorId !== actorId || result.page.next < after) {
        throw new Error("Private App events not available.");
      }
      return result.page;
    },
    inspectOwnedAppKernelControl,
    localSocketPath() {
      if (external()) throw new Error("Connect to a local Kernel first.");
      return process.env.DUYA_KERNEL_SOCKET?.trim() || join(root, "kernel.sock");
    },
    localPluginDataDir() {
      if (external()) throw new Error("Install plug-ins from the machine running the external Kernel.");
      return root;
    },
    restart: async () => {
      if (!child || external()) throw new Error("Restart the external Kernel where it is running.");
      await stop();
      return getEndpoint();
    },
    stop,
  };
}
