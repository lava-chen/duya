// Synthetic scenes only. No desktop provider or OS input is available in this runner.
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { ContinuousPrediction } from "../../agents/live/dist/engine/continuous.js";
import { runDexterSmoke, wireSocket } from "../../packages/ai/src/testing/dexter/real-smoke.mjs";
import { decodeDexterReply } from "../../packages/ai/dist/providers/dexter/protocol.js";
import { DexterPredictionEpisode } from "../../packages/ai/dist/providers/dexter/session.js";

const [mode = "fixture", ...paths] = process.argv.slice(2);
if (!["fixture", "dexter", "cloud", "all"].includes(mode))
  throw Error("Choose fixture, dexter, cloud or all");
const local = mode === "dexter" || mode === "all";
const remote = mode === "cloud" || mode === "all";
if (local && paths.length !== 3) throw Error("Expected pinned source, python and checkpoint");
if (remote && !process.env.DUYA_REALTIME_GEMINI_API_KEY) throw Error("Missing Gemini Live key");
const order = ["LEFT", "RIGHT", "ABSENT", "LEFT", "ABSENT", "RIGHT"];
const center = (side) => [side === "LEFT" ? 291 : 731, 223];
const scenes = order.map((side, i) => {
  const fields = ["LEFT", "RIGHT"].map((loc) => {
    const x = center(loc)[0] - 165;
    return `<rect x="${x}" y="202" width="330" height="42" rx="7" fill="white" stroke="#b4baca"/><text x="${x + 14}" y="227" font-size="15">${side === loc ? "Search projects" : loc === "LEFT" ? "Project title" : "Owner"}</text>`;
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" font-family="Liberation Sans"><rect width="1024" height="768" fill="#eef0f4"/><text x="126" y="164" font-size="25">Project settings</text>${fields.join("")}</svg>`;
  return {
    revision: i + 1,
    jpeg: execFileSync("magick", ["svg:-", "-quality", "92", "jpeg:-"], { input: svg }),
  };
});
const prompt =
  "Locate the field named Search projects in this image. Return only LEFT, RIGHT or ABSENT if missing.";
async function cloud(lane) {
  const { openLunaText } = await import("../../apps/desktop/live/luna-text.cjs");
  const { ModelRuntime } = await import("@duya/ai");
  const account = {
    meta: { accountId: "live", providerId: "google", label: "Live", authType: "api_key", status: "ready" },
    credential: { type: "api_key", key: process.env.DUYA_REALTIME_GEMINI_API_KEY },
  };
  const runtime = new ModelRuntime({ read: async (id) => (id === "live" ? account : undefined) });
  const usage = [];
  const generation = async (scene, signal) => {
    const luna = await openLunaText();
    return luna.send(prompt, signal, scene.jpeg, { finite: true, usage });
  };
  if (lane === "A" || lane === "B") return { generation, usage, async close() {} };
  const session = await runtime.openRealtimeSession(
    { id: "live-bench", providerId: "google", modelId: "gemini-4-live", accountId: "live" },
    {
      instructions:
        "For each numbered query use choose exactly once with the requested revision. Do not speak.",
      tools: [
        {
          name: "choose",
          parameters: {
            type: "object",
            properties: {
              side: { type: "string", enum: ["LEFT", "RIGHT", "ABSENT"] },
              revision: { type: "integer" },
            },
            required: ["side", "revision"],
          },
        },
      ],
    },
  );
  let pending,
    last = -Infinity,
    ended = false;
  const reader = (async () => {
    try {
      for await (const event of session.events()) {
        if (event.type === "usage") usage.push(event.usage);
        if (event.type === "go-away") break;
        if (event.type !== "tool-call") continue;
        const calls = event.calls.filter((c) => c.name === "choose" && c.args.revision === pending?.revision);
        await session.sendToolResponses(
          event.calls.map((c) => ({ id: c.id, name: c.name, response: { received: true } })),
        );
        if (calls.length === 1 && pending?.revision === calls[0].args.revision)
          pending.resolve(calls[0].args.side);
      }
    } finally {
      ended = true;
      pending?.reject(Error("Realtime ended"));
    }
  })();
  void reader.catch(() => {});
  return {
    usage,
    generation,
    realtime: async (scene, signal) => {
      if (ended || pending) throw Error("Realtime unavailable");
      await delay(Math.max(0, 1100 - (performance.now() - last)), null, { signal });
      await session.send({ type: "frame", bytes: scene.jpeg, mimeType: "image/jpeg" });
      last = performance.now();
      signal.throwIfAborted();
      const deferred = Promise.withResolvers();
      pending = { ...deferred, revision: scene.revision };
      const abort = () => deferred.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await Promise.all([
          session.send({ type: "text", text: prompt + " Use choose for revision " + scene.revision }),
          deferred.promise,
        ]);
        return await deferred.promise;
      } finally {
        signal.removeEventListener("abort", abort);
        pending = undefined;
      }
    },
    async close() {
      await session.close();
      await reader;
    },
  };
}

async function dexter(port, key) {
  const wire = wireSocket(port, key);
  const session = new DexterPredictionEpisode((bytes) => wire.socket.send(bytes));
  async function wait(type, signal) {
    for (let i = 0; i < 120; i++) {
      const bytes = await wire.next(signal);
      const reply = decodeDexterReply(bytes);
      const accepted = session.receive(bytes);
      if (reply.type === type && (type !== "actions" || accepted)) return reply;
    }
    throw Error("Dexter protocol mismatch");
  }
  const close = () => {
    session.close();
    wire.socket.close();
  };
  try {
    await wire.open();
    const startup = AbortSignal.timeout(120000);
    session.configure("linux");
    const config = await wait("server_config", startup);
    const rect = { x: 0, y: 0, w: 1024, h: 768 };
    session.setView(rect, rect, (r) => {
      if (r.x || r.y || r.w !== 1024 || r.h !== 768) throw Error("Unexpected prediction geometry");
      return scenes[0].jpeg;
    });
    await wait("view_set", startup);
    await wait("warmup_done", startup);
    let index = 0;
    return {
      close,
      async motor(scene, side, signal) {
        const instruction =
          'Click the text field with placeholder "Search projects" on the ' + side.toLowerCase() + " side.";
        const episode = "matrix_" + ++index;
        if (index === 1) session.begin(episode, instruction);
        else {
          session.reset(episode, instruction);
          await wait("session_ended", signal);
        }
        await wait("session_ready", signal);
        let x = 0.5,
          y = 0.75;
        for (let frameId = 1; frameId <= 29; frameId += 4) {
          session.submit({
            frame: scene.jpeg,
            state: [x, y, 0, 0, 0],
            frameId,
            timeSeconds: frameId / config.controlHz,
            request: true,
          });
          const actions = await wait("actions", signal);
          for (const row of actions.rows) {
            [x, y] = row;
            if (row[2] > 0.5) return [Math.round(x * 1024), Math.round(y * 768)];
          }
        }
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}
const percentiles = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const p = (q) => (sorted.length ? Math.round(sorted[Math.ceil(sorted.length * q) - 1] * 10) / 10 : null);
  return { n: sorted.length, p50: p(0.5), p95: p(0.95) };
};
async function run(port, key) {
  const motor = local ? await dexter(port, key) : undefined;
  const results = [];
  try {
    for (const lane of ["A", "B", "C", "D"]) {
      const provider = remote ? await cloud(lane) : undefined;
      const select = async (scene, signal) => {
        await delay(3, null, { signal });
        return order[scene.revision - 1];
      };
      const loop = new ContinuousPrediction(
        lane,
        {
          generation: provider?.generation ?? select,
          realtime: provider?.realtime ?? select,
          motor: motor?.motor ?? (async (_, side) => center(side)),
          center,
          verify(scene, side, [x, y]) {
            const [cx, cy] = center(side);
            return (
              order[scene.revision - 1] === side &&
              x >= cx - 165 &&
              x < cx + 165 &&
              y >= cy - 21 &&
              y < cy + 21
            );
          },
        },
        50000,
      );
      const trials = [];
      try {
        for (const scene of scenes) {
          const start = performance.now();
          const result = await loop.observe(scene);
          const expected = order[scene.revision - 1];
          trials.push({ expected, ...result, elapsedMs: performance.now() - start });
        }
      } finally {
        loop.stop();
        await provider?.close();
      }
      const hits = trials.filter((t) => t.outcome === "verified");
      const absent = trials.filter((t) => t.expected === "ABSENT");
      results.push({
        lane,
        verified: hits.length,
        present: trials.length - absent.length,
        absent: absent.length,
        abstained: absent.filter((t) => t.outcome === "absent").length,
        falseProposals: absent.filter((t) => t.outcome === "miss").length,
        responseMs: percentiles(trials.map((t) => t.responseMs)),
        verifiedMs: percentiles(hits.map((t) => t.elapsedMs)),
        motorMs: percentiles(trials.map((t) => t.motorMs)),
        usage: provider?.usage ?? null,
        trials,
      });
      if (trials.some((t) => ["error", "timeout"].includes(t.outcome))) process.exitCode = 1;
    }
    return { mode, physicalActions: 0, results };
  } finally {
    motor?.close();
  }
}
if (local) await runDexterSmoke(["--run", ...paths], "red", run);
else console.log(JSON.stringify(await run()));
