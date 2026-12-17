import { describe, expect, it, vi } from "vitest";
import type { ModelRuntime } from "@duya/ai";
import {
  Action, CapabilityRegistry, type Authorization, type CapabilityToken, type ActionPrediction,
  type ProviderRoute, type UsageCheckpoint,
} from "@duya/ai/inference";
import { createInferenceCallerBoundary, type InferenceCaller } from "./model-inference-caller.js";
import { openActionForCaller, registerHostAction, type HostActionProviderFactory } from "./model-inference-action.js";
import { inferenceGrant, TrustedInferenceHost } from "./model-inference-host.js";

const route: ProviderRoute = {
  profileId: "local", accountId: "test-account", model: { providerId: "dexter", modelId: "Dexter-1-0.8B" },
  endpoint: "http://127.0.0.1:8765/ws", capabilityId: Action.id, revision: "1",
};
const requester = { actorId: "actor", grantId: "grant" };
const input = { instructions: "Point at the synthetic target" };
const picture = () => Uint8Array.of(255, 216, 255, 217);
function observation(frameId: number, capturedAtMs = Date.now()) {
  return { frameId, capturedAtMs, image: picture(), state: [0, 1, 0, 0, 0] };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { resolve, promise };
}
function fixture(openOverride?: HostActionProviderFactory) {
  const registry = new CapabilityRegistry();
  const runtime = {
    capability<Service>(token: CapabilityToken<Service>, route: ProviderRoute, authorization: Authorization) {
      return registry.resolve(token, route, authorization);
    },
  } as ModelRuntime;
  const grant = { ...inferenceGrant(route), grant_id: requester.grantId, actor_id: requester.actorId,
    expires_at_ms: null, revoked_at_ms: null as number | null, policy: "allow", constraints: {} };
  const kernel = {
    onClose: () => () => {},
    actors: { get: async () => ({ actor: { status: "ACTIVE" } }) },
    resources: {
      grants: async () => ({ grants: [grant] }),
      revoke: async () => { grant.revoked_at_ms = Date.now(); return { revoked: true }; },
    },
    journal: { watch: async () => ({ unwatch: async () => {} }) },
  } as unknown as ConstructorParameters<typeof TrustedInferenceHost>[0];
  const checkpoints: UsageCheckpoint[] = [];
  const host = new TrustedInferenceHost(kernel, runtime, 50, 500, { record: value => { checkpoints.push(value); } });
  const boundary = createInferenceCallerBoundary(host);
  const caller = boundary.bind(requester, route);
  const episodes: ReturnType<typeof start>[] = [];
  function start(id: string) {
    const next = deferred<ActionPrediction>();
    const close = vi.fn();
    const predict = vi.fn(() => next.promise);
    const reply = (frameId: number, changes?: Partial<ActionPrediction>) => next.resolve({
      episodeId: id, readFrameId: frameId, firstFrameId: frameId + 1, steps: [[0, 1, 0, 0, 0]],
      ...changes,
    });
    return { id, close, predict, reply };
  }
  const open = vi.fn<HostActionProviderFactory>(openOverride ?? (async ({ episodeId }) => {
    const e = start(episodeId);
    episodes.push(e);
    return e;
  }));
  registerHostAction(registry, route, open);
  return { registry, host, boundary, caller, grant, episodes, open, checkpoints, connect: () => openActionForCaller(boundary, caller, input) };
}

describe("trusted Host Action capability", () => {
  it("rejects unreviewed routes, forged callers and nonmatching grants before opening a provider", async () => {
    const f = fixture();
    try {
      for (const endpoint of ["https://example.com/ws", "http://localhost:8765/ws", "http://127.0.0.1:8765/ws?secret=x"]) {
        expect(() => registerHostAction(f.registry, { ...route, endpoint }, f.open)).toThrow();
      }
      await expect(openActionForCaller(f.boundary, {} as InferenceCaller, input)).rejects.toThrow("Unrecognized");
      await expect(openActionForCaller(f.boundary, f.boundary.bind({ ...requester, actorId: "other" }, route), input))
        .rejects.toThrow();
      await expect(openActionForCaller(f.boundary, f.boundary.bind(requester, { ...route, revision: "2" }), input))
        .rejects.toThrow("not registered");
      await expect(openActionForCaller(f.boundary, f.caller, { ...input, endpoint: "http://example.com" } as typeof input))
        .rejects.toThrow("open request");
      expect(f.open).not.toHaveBeenCalled();
      f.grant.policy = "ask";
      await expect(f.connect()).rejects.toThrow();
      expect(f.open).not.toHaveBeenCalled();
    } finally { f.host.close(); }
  });

  it("snapshots the frame, permits one outstanding request and reports local observations only", async () => {
    const f = fixture();
    try {
      const session = await f.connect();
      const [e] = f.episodes;
      const obs = observation(1);
      const sending = session.submitObservation(obs);
      obs.image[0] = 0;
      obs.state[0] = 9;
      await sending;
      await expect(session.submitObservation(observation(2))).rejects.toThrow("backpressure");
      await vi.waitFor(() => expect(e.predict).toHaveBeenCalledWith(
        expect.objectContaining({ image: picture(), state: [0, 1, 0, 0, 0] }), expect.any(AbortSignal)));
      const reader = session.results()[Symbol.asyncIterator]();
      const pending = reader.next();
      expect(() => session.results()).toThrow("consumer");
      await expect(reader.next()).rejects.toThrow("receive");
      e.reply(1);
      await expect(pending).resolves.toMatchObject({ done: false, value: { episodeId: e.id, readFrameId: 1 } });
      await expect(session.submitObservation(observation(1))).rejects.toThrow("out of sequence");
      await expect(session.submitObservation(observation(2, Date.now() - 2000))).rejects.toThrow("stale");
      await expect(session.submitObservation({ ...observation(2), image: new Uint8Array(600_000) })).rejects.toThrow("limit");
      expect(e.predict).toHaveBeenCalledOnce();
      await session.close();
      expect(e.close).toHaveBeenCalledOnce();
      expect(session.usage()).toMatchObject({ status: "incomplete", measurements: expect.arrayContaining([
        { unit: "frames", dimension: "observations_dispatched", value: 1, source: "local_observation" },
        { unit: "action_steps", dimension: "prediction_steps_delivered", value: 1, source: "local_observation" },
      ]) });
      expect(f.checkpoints.flatMap(x => x.measurements).every(x => x.source === "local_observation")).toBe(true);
    } finally { f.host.close(); }
  });

  it("reset replaces the transport and drops an old completion after a new frame was dispatched", async () => {
    const f = fixture();
    try {
      const session = await f.connect();
      const [old] = f.episodes;
      await session.submitObservation(observation(1));
      await vi.waitFor(() => expect(old.predict).toHaveBeenCalledOnce());
      const reader = session.results()[Symbol.asyncIterator]();
      const reading = reader.next();
      await session.reset();
      expect(old.close).toHaveBeenCalledOnce();
      const next = f.episodes[1];
      expect(next.id).not.toBe(old.id);
      await session.submitObservation(observation(2));
      old.reply(1);
      next.reply(2);
      await expect(reading).resolves.toMatchObject({ value: { episodeId: next.id, readFrameId: 2 } });
    } finally { f.host.close(); }
  });

  it("drops stale provider frames and stale buffered predictions; fences malformed rows", async () => {
    const f = fixture();
    try {
      const session = await f.connect();
      const [e] = f.episodes;
      await session.submitObservation(observation(1));
      e.reply(1, { readFrameId: 2 });
      await vi.waitFor(() => expect(e.predict).toHaveBeenCalledOnce());
      await session.reset();
      const next = f.episodes[1];
      const captured = Date.now();
      await session.submitObservation(observation(2, captured));
      next.reply(2);
      await new Promise(resolve => setImmediate(resolve));
      const time = vi.spyOn(Date, "now").mockReturnValue(captured + 2000);
      const reader = session.results()[Symbol.asyncIterator]();
      const reading = reader.next();
      time.mockRestore();
      await session.reset();
      const final = f.episodes[2];
      await session.submitObservation(observation(3));
      final.reply(3, { steps: Array.from({ length: 129 }, () => [0, 0, 0, 0, 0]) });
      await expect(reading).rejects.toThrow("prediction transport failed");
      expect(final.close).toHaveBeenCalledOnce();
      expect(f.checkpoints.flatMap(x => x.measurements).every(x => x.dimension !== "prediction_steps_delivered" || x.value === 0)).toBe(true);
    } finally { f.host.close(); }
  });

  it("revocation aborts pending IO, closes transport and prevents late-result replay", async () => {
    const f = fixture();
    try {
      const session = await f.connect();
      const [e] = f.episodes;
      await session.submitObservation(observation(1));
      await vi.waitFor(() => expect(e.predict).toHaveBeenCalledOnce());
      const reader = session.results()[Symbol.asyncIterator]();
      const reading = reader.next();
      await f.host.revoke(requester);
      await expect(reading).resolves.toEqual({ done: true, value: undefined });
      expect(e.close).toHaveBeenCalledOnce();
      e.reply(1);
      await expect(reader.next()).resolves.toEqual({ done: true, value: undefined });
      await expect(f.connect()).rejects.toThrow();
      await expect(session.reset()).rejects.toThrow();
      expect(f.open).toHaveBeenCalledOnce();
    } finally { f.host.close(); }
  });

  it("closes a provider that returns after caller disconnection during open", async () => {
    const provider = deferred<Awaited<ReturnType<HostActionProviderFactory>>>();
    const f = fixture(async () => provider.promise);
    try {
      const result = f.connect();
      const outcome = expect(result).rejects.toThrow();
      await vi.waitFor(() => expect(f.open).toHaveBeenCalledOnce());
      f.boundary.unbind(f.caller);
      await outcome;
      const close = vi.fn();
      provider.resolve({ predict: vi.fn(), close });
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    } finally { f.host.close(); }
  });
});

describe("Action via actual Kernel and loopback Dexter-protocol fixture", () => {
  it.skipIf(!process.env.DUYA_TEST_ACTION_KERNEL)("opens the bound session and closes the socket on external revoke", async () => {
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const { readFileSync } = await import("node:fs");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { createRequire } = await import("node:module");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { connectClient } = await import("@duya-ai/client-sdk");
    const { ModelRuntime } = await import("@duya/ai");
    const { FileAccountStore } = await import("./account-store.js");
    const { createLocalDexterActionProvider } = await import("@duya/ai/action/dexter");
    const require = createRequire(import.meta.url);
    const { WebSocketServer } = createRequire(require.resolve("jsdom"))("ws");
    const { encode, decode } = require("@msgpack/msgpack");
    const fixtures = JSON.parse(readFileSync(new URL("../../../ai/src/testing/dexter/v106.fixture.json", import.meta.url), "utf8"));
    const jpeg = Buffer.from(fixtures.jpeg, "base64");
    const key = "b".repeat(64);
    const dir = await mkdtemp(join(tmpdir(), "duya-action-kernel-"));
    const socketPath = join(dir, "kernel.sock");
    const daemon = spawn(process.env.DUYA_TEST_ACTION_KERNEL!, [
      "serve", "--data-dir", join(dir, "data"), "--socket", socketPath, "--sandbox", "enforce",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    daemon.stderr?.resume();
    const exited = new Promise<void>(resolve => {
      daemon.once("exit", () => resolve());
      daemon.once("error", () => resolve());
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let authMatched = false, observed = 0, closed = 0;
    const sockets: { terminate(): void }[] = [];
    let fixtureError: Error | undefined;
    server.on("connection", (socket: {
      on(name: "message", cb: (bytes: Uint8Array) => void): void;
      on(name: "close", cb: () => void): void;
      send(bytes: Uint8Array): void;
      close(code: number): void;
      terminate(): void;
    }, upgrade: { headers: { authorization?: string }; url?: string }) => {
      sockets.push(socket);
      authMatched = upgrade.headers.authorization === `Bearer ${key}` && upgrade.url === "/ws";
      if (!authMatched) { socket.close(1008); return; }
      socket.on("close", () => { closed++; });
      socket.on("message", bytes => {
        try {
          const msg = decode(bytes);
          const send = (value: unknown) => socket.send(encode(value));
          switch (msg.type) {
            case "config": socket.send(Buffer.from(fixtures.serverConfig, "base64")); break;
            case "view": send({ type: "view_set", capture: msg.wanted }); break;
            case "warmup": send({ type: "warmup_done" }); break;
            case "session_begin": send({ type: "session_ready", session_id: msg.session_id }); break;
            case "instruction": break;
            case "obs":
              expect(Buffer.from(msg.frame)).toEqual(jpeg);
              observed++;
              send({ type: "obs_ack", session_id: msg.session_id, frame_id: msg.frame_id });
              if (observed === 1) send({ type: "actions", session_id: msg.session_id,
                rows: [[0.2, 0.3, 0, 0, 0]], read_frame_id: msg.frame_id, first_frame_id: msg.frame_id + 1,
                inference_ms: 0, step_status: "none" });
              break;
            default: throw new Error("Unexpected message in the fixture");
          }
        } catch (e) {
          fixtureError = e instanceof Error ? e : new Error("Fixture failed");
          socket.close(1002);
        }
      });
    });
    let client: Awaited<ReturnType<typeof connectClient>> | undefined;
    let external: typeof client;
    let host: TrustedInferenceHost | undefined;
    try {
      await once(server, "listening");
      for (let i = 0; i < 100 && !client; i++) {
        try { client = await connectClient(socketPath); } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
      }
      if (!client) throw new Error("Could not connect to test Kernel");
      external = await connectClient(socketPath);
      const spec = fileURLToPath(new URL("../../../../kernel/scripts/fixtures/model-inference-phase3.mjs", import.meta.url));
      await client.harnesses.register("action-test", { type: "command", program: process.execPath, args: [spec], cwd: null, env: {} });
      const { actor_id: actorId } = await client.actors.spawn({
        harness_spec: { type: "template", name: "action-test" }, idempotency_key: "action-test", grants: [],
      });
      const bound = { ...route, endpoint: `http://127.0.0.1:${server.address().port}/ws` };
      const { grant_id: grantId } = await client.resources.grant(actorId, {
        ...inferenceGrant(bound), policy: "allow", constraints: {}, expires_at_ms: null,
      });
      const registry = new CapabilityRegistry();
      const runtime = new ModelRuntime(new FileAccountStore(dir), { capabilityRegistry: registry });
      const rect = { x: 0, y: 0, w: 8, h: 8 };
      registerHostAction(registry, bound, createLocalDexterActionProvider({
        endpoint: bound.endpoint, key, display: rect, wanted: rect, warmup: () => jpeg,
      }));
      host = new TrustedInferenceHost(client, runtime);
      const boundary = createInferenceCallerBoundary(host);
      const caller = boundary.bind({ actorId, grantId }, bound);
      const session = await openActionForCaller(boundary, caller, input);
      const reader = session.results()[Symbol.asyncIterator]();
      await session.submitObservation({ ...observation(1), image: jpeg });
      await expect(reader.next()).resolves.toMatchObject({
        done: false, value: { readFrameId: 1, firstFrameId: 2, steps: [[0.2, 0.3, 0, 0, 0]] },
      });
      const pending = reader.next();
      await session.submitObservation({ ...observation(2), image: jpeg });
      await vi.waitFor(() => expect(observed).toBe(2), { timeout: 500 });
      expect((await external.resources.revoke(actorId, grantId)).revoked).toBe(true);
      await expect(pending).resolves.toEqual({ done: true, value: undefined });
      await vi.waitFor(() => expect(closed).toBe(1), { timeout: 1500 });
      await expect(openActionForCaller(boundary, caller, input)).rejects.toThrow();
      expect(authMatched).toBe(true);
      expect(observed).toBe(2);
      expect(fixtureError).toBeUndefined();
    } finally {
      host?.close();
      client?.close();
      external?.close();
      for (const active of sockets) active.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      daemon.kill("SIGTERM");
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  }, 10_000);
});
