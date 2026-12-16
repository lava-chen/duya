import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { decode, encode } from "@msgpack/msgpack";
import { createLocalDexterActionProvider } from "@duya/ai/action/dexter";

const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(require.resolve("jsdom"))("ws");
const fixtures = JSON.parse(readFileSync(new URL("./v106.fixture.json", import.meta.url), "utf8"));
const jpeg = Buffer.from(fixtures.jpeg, "base64");
const rect = { x: 0, y: 0, w: 8, h: 8 };
const key = "synthetic-test-key";
const signal = () => new AbortController().signal;
const options = endpoint => ({ endpoint, key, display: rect, wanted: rect, warmup: () => jpeg });
const route = endpoint => ({ profileId: "fixture", model: { providerId: "dexter", modelId: "dexter-1-0.8b" },
  capabilityId: "duya.action@1", accountId: "fixture", endpoint, revision: "fixture" });
const request = endpoint => ({ route: route(endpoint), episodeId: "synthetic", instructions: "Point to the tile.", signal: signal() });
const observation = { frameId: 1, capturedAtMs: Date.now(), image: jpeg, state: [0, 0, 0, 0, 0] };
const result = msg => ({ type: "actions", session_id: msg.session_id, rows: [[0.1, 0.3, 0, 0, 0]],
  first_frame_id: msg.frame_id + 1, read_frame_id: msg.frame_id, inference_ms: 0 });

async function testServer(onObservation) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const connections = [];
  server.on("connection", (socket, request) => {
    connections.push(request.headers.authorization);
    const send = value => socket.send(encode(value));
    socket.on("message", raw => {
      const msg = decode(raw);
      switch (msg.type) {
        case "config": socket.send(Buffer.from(fixtures.serverConfig, "base64")); break;
        case "view": send({ type: "view_set", capture: msg.wanted }); break;
        case "warmup": send({ type: "warmup_done" }); break;
        case "session_begin": send({ type: "session_ready", session_id: msg.session_id }); break;
        case "obs": onObservation(msg, send); break;
      }
    });
  });
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/ws`,
    connections,
    close() {
      for (const socket of server.clients) socket.terminate();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

test("calls only the pinned authenticated loopback route and passes finite exact-frame predictions", async t => {
  const server = await testServer((msg, send) => {
    send({ ...result(msg), session_id: "stale" });
    send(result(msg));
  });
  t.after(() => server.close());
  const provider = createLocalDexterActionProvider(options(server.endpoint));
  await assert.rejects(provider({ ...request(server.endpoint), route: route("http://127.0.0.1:9/ws") }), /pinned/);
  assert.deepEqual(server.connections, []);
  const episode = await provider(request(server.endpoint));
  t.after(() => episode.close());
  assert.deepEqual(server.connections, [`Bearer ${key}`]);
  assert.deepEqual(await episode.predict(observation, signal()), {
    episodeId: "synthetic", readFrameId: 1, firstFrameId: 2, steps: [[0.1, 0.3, 0, 0, 0]],
  });
});

test("cancels and permanently fences a pending episode", async t => {
  let sent;
  const received = new Promise(resolve => { sent = resolve; });
  const server = await testServer((msg, send) => sent(() => send(result(msg))));
  t.after(() => server.close());
  const provider = createLocalDexterActionProvider(options(server.endpoint));
  const controller = new AbortController();
  const episode = await provider({ ...request(server.endpoint), signal: controller.signal });
  t.after(() => episode.close());
  const pending = episode.predict(observation, signal());
  const late = await received;
  controller.abort("never forwarded");
  late();
  await assert.rejects(pending, /cancelled/);
  await assert.rejects(episode.predict({ ...observation, frameId: 2 }, signal()), /unavailable/);
  assert.equal(server.connections.length, 1);
});

test("rejects credential destinations outside the exact loopback path, including redirects", async t => {
  for (const bad of [
    "http://localhost:4444/ws", "http://127.0.0.2:4444/ws", "http://127.1:4444/ws",
    "https://127.0.0.1:4444/ws", "http://127.0.0.1:4444/ws?", "http://127.0.0.1:4444/ws#",
    "http://user:fake@127.0.0.1:4444/ws", "http://127.0.0.1:4444/other",
  ]) assert.throws(() => createLocalDexterActionProvider(options(bad)), /pinned/);
  let redirected = 0;
  const target = createServer(() => { redirected++; });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  t.after(() => target.close());
  const server = createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/ws` });
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}/ws`;
  await assert.rejects(createLocalDexterActionProvider(options(endpoint))(request(endpoint)), /disconnected/);
  assert.equal(redirected, 0);
});
