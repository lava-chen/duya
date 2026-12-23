import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KernelEndpoint } from "../shared/ipc-contract";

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

export function createKernelHost(executable: string) {
  const root = process.env.DUYA_DATA_ROOT?.trim() || process.env.DUYA_DATA_DIR?.trim() || join(homedir(), ".duya");
  let child: ChildProcess | undefined;
  let pending: Promise<KernelEndpoint> | undefined;
  let discovery: Promise<KernelEndpoint> | undefined;
  let stopTask: Promise<void> | undefined;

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

    const running = spawn(executable, ["serve", "--data-dir", root, "--socket", socket, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child = running;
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
        running.stdout?.off("data", onData);
        running.stdout?.resume();
        resolve({ wsUrl: `ws://127.0.0.1:${found[1]}/`, token, mode: "embedded", localConnectorHost: true });
      };
      running.stdout?.on("data", onData);
      running.once("error", () => reject(new Error("Could not start the Kernel binary.")));
      running.once("close", () => {
        clearTimeout(timeout);
        if (child === running) { child = undefined; pending = undefined; }
        reject(new Error("Kernel stopped before its protected endpoint was ready."));
      });
    });
    return pending;
  }

  function stop(): Promise<void> {
    if (stopTask) return stopTask;
    const running = child;
    if (!running) return Promise.resolve();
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
    return stopTask;
  }

  async function getEndpoint() {
    if (stopTask) await stopTask;
    if (!discovery) discovery = start().finally(() => { discovery = undefined; });
    return discovery;
  }

  return {
    getEndpoint,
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
