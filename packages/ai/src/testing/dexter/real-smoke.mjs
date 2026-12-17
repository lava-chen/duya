/** Prediction-only Dexter acceptance probe. See README.md for preflight and limits. */
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { DEXTER_UPSTREAM_COMMIT, decodeDexterReply } from "../../../dist/providers/dexter/protocol.js";
import { DexterPredictionEpisode } from "../../../dist/providers/dexter/session.js";

const here = dirname(fileURLToPath(import.meta.url));
const CHECKPOINT_SHA = "55ba0e092d13f1369c4c2966d5d9c35be05011b38d0451a3bd19b5839fa13639";
const CHECKPOINT_BYTES = 4_433_456_944;
const MIN_RAM_MIB = 10 * 1024; // Guardrail, not an official minimum or a measured peak.
const MIN_GPU_MIB = 8 * 1024;
const WS_TIMEOUT_MS = 30_000;
const SHAPE = Object.freeze({ x: 0, y: 0, w: 1024, h: 768 });

function command(file, args) {
  return execFileSync(file, args, { encoding: "utf8", timeout: 5000 }).trim();
}

function preflight() {
  const avail = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+) kB$/m);
  if (!avail) throw new Error("Could not determine Fedora host memory.");
  const [gpu, total, free, driver] = command("nvidia-smi", [
    "--id=0", "--query-gpu=name,memory.total,memory.free,driver_version", "--format=csv,noheader,nounits",
  ]).split(",").map(x => x.trim());
  const result = {
    ram_available_mib: Math.floor(Number(avail[1]) / 1024),
    gpu, gpu_total_mib: Number(total), gpu_free_mib: Number(free), driver,
  };
  console.log(JSON.stringify({ stage: "preflight", ...result }));
  return result.ram_available_mib >= MIN_RAM_MIB && result.gpu_free_mib >= MIN_GPU_MIB;
}

async function fileSha256(path) {
  const sum = createHash("sha256");
  for await (const bytes of createReadStream(path)) sum.update(bytes);
  return sum.digest("hex");
}

function spawnServer(python, runtimeDir, checkpoint, key) {
  const child = spawn(python, [resolve(here, "serve-local.py"), checkpoint], {
    cwd: runtimeDir,
    // Only local files or loopback may be used by this probe. Avoid inherited
    // authorization tokens and force Hugging Face/Transformers offline.
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
      DEXTER_SERVER_KEY: key, PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const status = { metadata: [] };
  const exit = new Promise(resolveExit => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
    child.once("error", () => resolveExit({ code: null, signal: "spawn_error" }));
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    try {
      const value = JSON.parse(line);
      if (["listening", "stopped"].includes(value.stage)) status.metadata.push(value);
    } catch { /* unstructured upstream stdout is not part of the report */ }
  });
  return { child, status, exit, lines };
}

export function wireSocket(port, key) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/u.test(key)) throw new Error("Invalid local socket parameters.");
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  socket.binaryType = "arraybuffer";
  const queue = [];
  let waiter;
  let failure;
  const rejectPending = error => {
    failure ??= error;
    waiter?.reject(failure);
    waiter = undefined;
  };
  socket.addEventListener("close", event => rejectPending(new Error(`Dexter socket closed (${event.code}).`)));
  socket.addEventListener("error", () => rejectPending(new Error("Dexter socket failed.")));
  socket.addEventListener("message", event => {
    if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > 4 * 1024 * 1024 || queue.length >= 64) {
      rejectPending(new Error("Dexter socket exceeded the bounded receive buffer."));
      socket.close();
      return;
    }
    const bytes = new Uint8Array(event.data);
    if (waiter) {
      const pending = waiter;
      waiter = undefined;
      pending.resolve(bytes);
    } else queue.push(bytes);
  });
  return {
    socket,
    async open() {
      if (socket.readyState === WebSocket.OPEN) return;
      // Listen before first WS event; also reject if a connection is refused.
      await Promise.race([
        once(socket, "open", { signal: AbortSignal.timeout(5000) }),
        once(socket, "close", { signal: AbortSignal.timeout(5000) }).then(() => { throw new Error("Dexter connection refused."); }),
      ]);
    },
    next(deadline) {
      if (failure) return Promise.reject(failure);
      if (deadline.aborted) return Promise.reject(new Error("Dexter receive timed out."));
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolveMessage, reject) => {
        const onAbort = () => {
          waiter = undefined;
          reject(new Error("Dexter receive timed out."));
        };
        deadline.addEventListener("abort", onAbort, { once: true });
        waiter = {
          resolve: bytes => { deadline.removeEventListener("abort", onAbort); resolveMessage(bytes); },
          reject: error => { deadline.removeEventListener("abort", onAbort); reject(error); },
        };
      });
    },
  };
}

function syntheticJpeg(capture, color) {
  const { w, h } = capture;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 100 || h < 100 || w > 1920 || h > 1080) {
    throw new Error("Dexter chose an unsupported synthetic capture size.");
  }
  return execFileSync("magick", [
    "-size", `${w}x${h}`, "xc:#f0f0f0",
    "-fill", color, "-draw", `circle ${Math.floor(w / 2)},${Math.floor(h / 2)} ${Math.floor(w / 2) + 48},${Math.floor(h / 2)}`,
    "-quality", "80", "jpeg:-",
  ], { timeout: 3000, maxBuffer: 256 * 1024 });
}

export async function exercise(port, key, makeFrame = syntheticJpeg, firstTarget = "red") {
  if (firstTarget !== "red" && firstTarget !== "blue") throw new Error("Invalid synthetic target.");
  const secondTarget = firstTarget === "red" ? "blue" : "red";
  const wire = wireSocket(port, key);
  const session = new DexterPredictionEpisode(bytes => wire.socket.send(bytes));
  let lastAcceptedBytes;
  let lastAcceptedResult;
  let controlHz;
  let oldChunksObserved = 0;
  const accept = async (type, predicate = () => true, timeout = WS_TIMEOUT_MS) => {
    const deadline = AbortSignal.timeout(timeout);
    for (let i = 0; i < 96; i++) {
      const bytes = await wire.next(deadline);
      const reply = decodeDexterReply(bytes);
      const accepted = session.receive(bytes);
      if (reply.type === "actions") {
        if (accepted) { lastAcceptedResult = accepted; lastAcceptedBytes = bytes; }
        else oldChunksObserved++;
      }
      if (reply.type === type && predicate(reply, accepted)) return reply;
    }
    throw new Error(`Dexter did not return ${type} within the message budget.`);
  };
  try {
    await wire.open();
    session.configure("linux");
    ({ controlHz } = await accept("server_config"));
    let frameA, frameB, negotiated;
    session.setView(SHAPE, SHAPE, capture => {
      negotiated = capture;
      frameA = makeFrame(capture, "#d33656");
      frameB = makeFrame(capture, "#2492d2");
      return frameA;
    });
    const warmBegin = performance.now();
    await accept("view_set");
    await accept("warmup_done", undefined, 120_000);
    const warmMs = performance.now() - warmBegin;
    const first = "duya_synthetic_a";
    const second = "duya_synthetic_b";
    session.begin(first, `Move the pointer toward the center of the ${firstTarget} circle.`);
    await accept("session_ready", reply => reply.session_id === first);
    const predict = async (id, frame, start, expiredChunk) => {
      const started = performance.now();
      session.submit({ frame, state: [0.12, 0.24, 0, 0, 0], frameId: start, timeSeconds: start / controlHz, request: true });
      if (expiredChunk && session.receive(expiredChunk) !== undefined) {
        throw new Error("Old action chunk accepted with a fresh request outstanding.");
      }
      await accept("actions", (reply, accepted) => Boolean(accepted) && reply.session_id === id && reply.read_frame_id === start);
      if (lastAcceptedResult !== undefined && lastAcceptedResult.session_id === id && lastAcceptedResult.read_frame_id === start) {
        const stats = {
          episode: id, frame_id: start, row_count: lastAcceptedResult.rows.length,
          round_trip_ms: Math.round((performance.now() - started) * 10) / 10,
          inference_ms: Math.round(lastAcceptedResult.inference_ms * 10) / 10,
        };
        if (session.receive(lastAcceptedBytes) !== undefined) throw new Error("Duplicate action chunk was accepted.");
        return stats;
      }
      throw new Error("Dexter returned no accepted prediction.");
    };
    const firstStats = await predict(first, firstTarget === "red" ? frameA : frameB, 1);
    const oldBytes = lastAcceptedBytes;
    session.reset(second, `Move the pointer toward the center of the ${secondTarget} circle.`);
    if (session.receive(oldBytes) !== undefined) throw new Error("Old-episode action chunk accepted during reset.");
    await accept("session_ended", reply => reply.session_id === first);
    await accept("session_ready", reply => reply.session_id === second);
    if (session.receive(oldBytes) !== undefined) throw new Error("Old-episode action chunk accepted after reset.");
    const results = [firstStats];
    for (let i = 1; i <= 5; i++) {
      results.push(await predict(second, secondTarget === "blue" ? frameB : frameA, i, i === 1 ? oldBytes : lastAcceptedBytes));
    }
    return {
      stage: "predictions", capture: negotiated, control_hz: controlHz,
      warmup_ms: Math.round(warmMs * 10) / 10, results,
      old_chunks_observed_on_socket: oldChunksObserved,
      replayed_duplicate_and_old_episode_refused: true,
      physical_actions: 0,
    };
  } finally {
    session.close();
    wire.socket.close();
  }
}

export async function runDexterSmoke(args = process.argv.slice(2), firstTarget = "red", runProbe = exercise) {
  if (process.platform !== "linux") throw new Error("This preflight is Linux/Fedora-only.");
  const [mode, source, python, checkpoint] = args;
  if (!(mode === "--preflight" && !source) && !(mode === "--run" && source && python && checkpoint)) {
    throw new Error("Usage: node real-smoke.mjs --preflight | --run <pinned-source> <isolated-python3.13> <verified-checkpoint>");
  }
  if (!preflight()) {
    console.error(`Not launched: require at least ${MIN_RAM_MIB} MiB available RAM and ${MIN_GPU_MIB} MiB free VRAM.`);
    process.exitCode = 2;
  } else if (mode === "--run") {
    const checkout = realpathSync(source);
    if (command("git", ["-C", checkout, "rev-parse", "HEAD"]) !== DEXTER_UPSTREAM_COMMIT
        || command("git", ["-C", checkout, "status", "--porcelain", "--untracked-files=no"]) !== "") {
      throw new Error("The upstream checkout must be clean and at the pinned revision.");
    }
    // Keep the venv's python symlink intact so the interpreter does not lose its environment.
    const interpreter = resolve(python);
    if (command(interpreter, ["-c", "import sys;print('.'.join(map(str, sys.version_info[:2])))"]) !== "3.13") {
      throw new Error("The isolated Dexter runtime needs Python 3.13.");
    }
    const model = realpathSync(checkpoint);
    const weights = resolve(model, "pretrained_model/model.safetensors");
    if (statSync(weights).size !== CHECKPOINT_BYTES || await fileSha256(weights) !== CHECKPOINT_SHA) {
      throw new Error("The model weights do not match the official pinned SHA-256.");
    }
    if (!preflight()) throw new Error("Available hardware resources dropped before launch.");
    const key = randomBytes(32).toString("hex");
    const server = spawnServer(interpreter, resolve(checkout, "src/server"), model, key);
    const cancelStartup = new AbortController();
    try {
      const started = performance.now();
      const info = await Promise.race([
        (async () => {
          while (!server.status.metadata.length && performance.now() - started < 120_000) {
            await sleep(100, undefined, { signal: cancelStartup.signal });
          }
          if (!server.status.metadata.length) throw new Error("Dexter server startup timed out.");
          return server.status.metadata[0];
        })(),
        server.exit.then(() => { throw new Error("Dexter server exited before startup."); }),
      ]);
      if (info.stage !== "listening" || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535) {
        throw new Error("Invalid local server startup message.");
      }
      console.log(JSON.stringify(info));
      const observations = await runProbe(info.port, key, undefined, firstTarget);
      console.log(JSON.stringify({
        ...observations, upstream_commit: DEXTER_UPSTREAM_COMMIT, checkpoint_sha256: CHECKPOINT_SHA,
      }));
    } finally {
      cancelStartup.abort();
      server.child.kill("SIGTERM");
      const finished = await Promise.race([server.exit.then(() => true), sleep(7000, false, { ref: false })]);
      if (!finished) {
        server.child.kill("SIGKILL");
        await server.exit;
      }
      server.lines.close();
      const memory = server.status.metadata.find(item => item.stage === "stopped");
      if (memory) console.log(JSON.stringify(memory));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runDexterSmoke();
}
