#!/usr/bin/env node
/**
 * Self-contained local runner that boots an ephemeral `duya-kerneld`, mounts an in-process
 * mock `/models/mock` provider, spawns a harness command, sends a prompt, streams journal
 * events to stdout, and tears everything down cleanly on idle park or termination.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectClient } from "../sdk/typescript/packages/client-sdk/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TERMINAL_EVENTS = new Set(["ACTOR_PARKED", "ACTOR_TERMINATED", "ACTOR_FAILED"]);

export function parseArgs(argv) {
  const opts = {
    cmd: null,
    args: [],
    prompt: "Hello from dev-harness",
    workspace: null,
    mockReply: "Duya is ready",
    kernelBin: null,
    timeoutMs: 30_000,
    keepData: false,
    readOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      opts.args.push(...argv.slice(i + 1));
      break;
    }
    if (token === "--cmd") {
      opts.cmd = argv[++i] ?? null;
    } else if (token === "--arg") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --arg");
      opts.args.push(argv[++i]);
    } else if (token === "--prompt") {
      opts.prompt = argv[++i] ?? "";
    } else if (token === "--workspace") {
      opts.workspace = argv[++i] ?? null;
    } else if (token === "--mock-reply") {
      opts.mockReply = argv[++i] ?? "";
    } else if (token === "--kernel-bin") {
      opts.kernelBin = argv[++i] ?? null;
    } else if (token === "--timeout-ms") {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--timeout-ms must be a positive number");
      }
      opts.timeoutMs = parsed;
    } else if (token === "--keep-data") {
      opts.keepData = true;
    } else if (token === "--read-only") {
      opts.readOnly = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return opts;
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findKernelBinary(explicitPath, options = {}) {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const binName = process.platform === "win32" ? "duya-kerneld.exe" : "duya-kerneld";

  const candidates = [];
  if (explicitPath) candidates.push(path.resolve(explicitPath));
  if (env.DUYA_KERNELD_BIN) candidates.push(path.resolve(env.DUYA_KERNELD_BIN));
  candidates.push(
    path.join(repoRoot, "kernel", "target", "debug", binName),
    path.join(repoRoot, "kernel", "target", "release", binName),
  );
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, binName));
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function splitIntoChunks(text) {
  if (text.length <= 3) return [text];
  const size = Math.ceil(text.length / 3);
  const chunks = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

export function createMockModelResponder({ replyText = "Duya is ready" } = {}) {
  let invokeCount = 0;

  return function respond(payload = {}) {
    const { resource, action, args, stream } = payload;
    if (resource !== "/models/mock" || action !== "complete") {
      return {
        ok: false,
        deltas: [],
        error: {
          code: "RESOURCE_NOT_FOUND",
          message: `unknown mock provider resource ${resource}:${action}`,
          retryable: false,
        },
      };
    }

    invokeCount += 1;
    const text = replyText && replyText.length > 0
      ? replyText
      : `[mock:${String(args?.prompt ?? "").slice(0, 64)}:done]`;
    const chunks = splitIntoChunks(text);

    return {
      ok: true,
      deltas: stream ? chunks.map((token, idx) => ({ chunk_index: idx, data: { token } })) : [],
      result: {
        output: { text, invoke_count: invokeCount },
        usage: {
          input_tokens: 10,
          output_tokens: Math.max(1, Math.ceil(text.length / 4)),
          cost_micros_usd: 25,
          invocations: 1,
          read_bytes: 0,
        },
      },
    };
  };
}

function startMockProviderServer(socketPath, responder) {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.frame !== "call" || frame.op !== "provider.invoke") continue;
        const response = responder(frame.payload);
        if (response.ok) {
          for (const delta of response.deltas) {
            sock.write(`${JSON.stringify({
              frame: "push",
              kind: "delta",
              actor_id: "provider",
              call_id: frame.id,
              chunk_index: delta.chunk_index,
              data: delta.data,
            })}\n`);
          }
          sock.write(`${JSON.stringify({
            frame: "reply",
            id: frame.id,
            ok: true,
            result: response.result,
          })}\n`);
        } else {
          sock.write(`${JSON.stringify({
            frame: "reply",
            id: frame.id,
            ok: false,
            error: response.error,
          })}\n`);
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve({
      server,
      close: () => new Promise((done) => {
        for (const sock of sockets) sock.destroy();
        sockets.clear();
        server.close(() => done());
      }),
    }));
  });
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function waitForExit(proc, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve();
    }, timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.cmd) {
    throw new Error(
      'Missing --cmd "<command>". Usage: node scripts/dev-harness.mjs --cmd "<command>" [--arg <arg>...] [--prompt "<text>"] [--workspace <dir>] [--mock-reply "<text>"] [--kernel-bin <path>] [--timeout-ms <ms>] [--keep-data]',
    );
  }

  const kernelBin = findKernelBinary(opts.kernelBin);
  if (!kernelBin) {
    throw new Error("Could not find duya-kerneld binary. Run `npm run kernel:build` or pass --kernel-bin <path>.");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-dev-harness-"));
  const dataDir = path.join(tmpDir, "data");
  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : path.join(tmpDir, "workspace");
  const kernelSock = path.join(tmpDir, "kernel.sock");
  const providerSock = path.join(tmpDir, "mock-provider.sock");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const responder = createMockModelResponder({ replyText: opts.mockReply });
  const providerServer = await startMockProviderServer(providerSock, responder);
  const kernelProc = spawn(
    kernelBin,
    ["serve", "--data-dir", dataDir, "--socket", kernelSock, "--durability", "full", "--log-level", "warn"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let kernelStderr = "";
  kernelProc.stderr.on("data", (d) => {
    kernelStderr += d.toString();
  });

  let client = null;
  let watch = null;

  try {
    await Promise.all([waitForFile(kernelSock), waitForFile(`${kernelSock}.h`)]);
    client = await connectClient(kernelSock);

    await client.resources.registerProvider({
      prefix: "/models/",
      endpoint: { type: "unix_socket", path: providerSock },
      descriptors: [
        {
          resource: "/models/mock",
          action: "complete",
          description: "Mock streaming LLM provider",
          args_schema: { type: "object" },
          result_schema: null,
          side_effect: false,
          fast_path: false,
        },
      ],
    });

    await client.harnesses.register("dev-harness", {
      type: "command",
      program: opts.cmd,
      args: opts.args,
      cwd: null,
      env: {},
    });

    const spawned = await client.actors.spawn({
      harness_spec: { type: "template", name: "dev-harness" },
      mounts: [
        {
          virtual_path: "/workspace",
          host_path: workspaceDir,
          mode: opts.readOnly ? "read_only" : "read_write",
        },
      ],
      grants: [
        { resource_pattern: "/fs", actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null },
        { resource_pattern: "/models/mock", actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null },
        { resource_pattern: "/process", actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null },
      ],
      budget: { max_cost_micros_usd: 1_000_000 },
      supervision: {
        on_parent_terminate: "cascade_kill",
        on_parent_cancel: "propagate_cancel",
        on_child_failure: "notify_parent",
      },
      metadata: {},
      correlation_id: null,
      idempotency_key: "dev-harness-spawn-1",
    });

    let resolveDone;
    let rejectDone;
    const donePromise = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const timer = setTimeout(() => {
      rejectDone(new Error(`Timed out after ${opts.timeoutMs}ms waiting for actor to park or terminate`));
    }, opts.timeoutMs);

    watch = await client.journal.watch(
      { actor_id: spawned.actor_id, from_seq: 0, include_ephemeral: true, include_children: false },
      {
        onEvent: (ev) => {
          console.log(JSON.stringify(ev));
          if (TERMINAL_EVENTS.has(ev.event_type)) {
            clearTimeout(timer);
            resolveDone(ev);
          }
        },
        onDelta: (delta) => {
          console.log(JSON.stringify({ event_type: "DELTA", delta }));
        },
      },
    );

    await client.channels.send({
      actor_id: spawned.actor_id,
      payload: { text: opts.prompt, prompt: opts.prompt, goal: opts.prompt },
      priority: "normal",
      correlation_id: null,
      idempotency_key: "dev-harness-msg-1",
    });

    const terminalEvent = await donePromise;
    if (terminalEvent.event_type === "ACTOR_FAILED") {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error("dev-harness failed:", err.message);
    if (kernelStderr) console.error("kerneld stderr:\n", kernelStderr);
    process.exitCode = 1;
  } finally {
    try {
      await watch?.unwatch();
    } catch {}
    try {
      client?.close();
    } catch {}
    kernelProc.kill("SIGTERM");
    await waitForExit(kernelProc);
    await providerServer.close();
    if (opts.keepData) {
      console.error(`Kept ephemeral data dir: ${tmpDir}`);
    } else {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run();
}
