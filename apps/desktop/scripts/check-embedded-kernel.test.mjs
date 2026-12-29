import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { checkEmbeddedKernel } from "./check-embedded-kernel.mjs";

const token = "a".repeat(64);
const validHealth = { version: "0.1.0", protocol_version: "1", capabilities: ["environment-first-v1"] };

async function withFakeEndpoint(t, statusFor, testBody) {
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    const status = statusFor(req.headers["sec-websocket-protocol"]);
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await testBody({ mode: "embedded", wsUrl: `ws://127.0.0.1:${server.address().port}/`, token });
}

test("authenticates the health RPC after probing both denied handshakes", async t => {
  const protocols = new Set();
  await withFakeEndpoint(t, header => { protocols.add(header); return "401 Unauthorized"; }, async endpoint => {
    let closed = 0;
    await checkEmbeddedKernel(endpoint, "0.1.0", async (url, options) => {
      assert.equal(url, endpoint.wsUrl);
      assert.equal(options.token, token);
      return { health: async () => validHealth, close: () => { closed++; } };
    });
    assert.equal(closed, 1);
  });
  assert.deepEqual(protocols, new Set([undefined, `duya.v1, duya.auth.0${token.slice(1)}`]));
});

test("rejects a listener that accepts an unauthenticated handshake", async t => {
  await withFakeEndpoint(t, () => "200 OK", endpoint =>
    assert.rejects(checkEmbeddedKernel(endpoint, "0.1.0", () => assert.fail("must not connect")), /without a token/));
});

test("rejects a mismatched packaged kernel and closes the client", async t => {
  await withFakeEndpoint(t, () => "401 Unauthorized", async endpoint => {
    let closed = 0;
    await assert.rejects(checkEmbeddedKernel(endpoint, "0.1.0", async () => ({
      health: async () => ({ ...validHealth, version: "0.2.0" }),
      close: () => { closed++; },
    })), /Kernel version/);
    assert.equal(closed, 1);
  });
});
