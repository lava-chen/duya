import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { decode, encode } from "@msgpack/msgpack";
import { exercise } from "./real-smoke.mjs";

// Use the WebSocket server already installed by the repository's jsdom dev
// dependency. The real probe uses Node WebSocket, not jsdom or this server.
const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(require.resolve("jsdom"))("ws");
const fixtures = JSON.parse(readFileSync(new URL("./v106.fixture.json", import.meta.url), "utf8"));
const jpeg = Buffer.from(fixtures.jpeg, "base64");
const key = "a".repeat(64);

test("binary loopback carries predictions and reset, rejecting expired action chunks (fixture only)", { timeout: 8000 }, async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const received = [];
  const auth = [];
  server.on("connection", (socket, request) => {
    auth.push({ key: request.headers.authorization, url: request.url });
    socket.on("message", raw => {
      const msg = decode(raw);
      received.push(msg);
      const send = value => socket.send(encode(value));
      switch (msg.type) {
        case "config": socket.send(Buffer.from(fixtures.serverConfig, "base64")); break;
        case "view": send({ type: "view_set", capture: msg.wanted }); break;
        case "warmup": send({ type: "warmup_done" }); break;
        case "session_begin": send({ type: "session_ready", session_id: msg.session_id }); break;
        case "session_end": send({ type: "session_ended", session_id: msg.session_id }); break;
        case "instruction": break;
        case "obs":
          send({ type: "obs_ack", session_id: msg.session_id, frame_id: msg.frame_id });
          send({
            type: "actions", session_id: msg.session_id,
            rows: [[0.2, 0.3, 0, 0, 0]],
            first_frame_id: msg.frame_id + 1, read_frame_id: msg.frame_id,
            inference_ms: 0, step_status: "none",
          });
          break;
        default:
          socket.close(1002);
      }
    });
  });
  try {
    // Synthetic 8×8 golden bytes are sufficient for a transport fixture.
    // The real upstream requires correctly sized, negotiated media.
    const result = await exercise(server.address().port, key, () => jpeg);
    assert.deepEqual(auth, [{ key: `Bearer ${key}`, url: "/ws" }]);
    assert.equal(result.physical_actions, 0);
    assert.equal(result.replayed_duplicate_and_old_episode_refused, true);
    assert.deepEqual(
      result.results.map(({ episode, frame_id }) => [episode, frame_id]),
      [["duya_synthetic_a", 1], ...[1, 2, 3, 4, 5].map(id => ["duya_synthetic_b", id])],
    );
    assert.deepEqual(received.filter(msg => msg.type.startsWith("session_")).map(({type,session_id}) => [type,session_id]), [
      ["session_begin", "duya_synthetic_a"],
      ["session_end", "duya_synthetic_a"],
      ["session_begin", "duya_synthetic_b"],
    ]);
    assert.ok(received.filter(msg => msg.type === "obs").every(msg => Buffer.from(msg.frame).equals(jpeg)));
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
