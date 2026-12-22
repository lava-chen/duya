import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { connectWsClient } from "../../../sdk/typescript/packages/client-sdk/ws.mjs";

function handshakeStatus(endpoint, protocols) {
  const url = new URL(endpoint);
  url.protocol = "http:";
  return new Promise((resolve, reject) => {
    const headers = {
      Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
      ...(protocols ? { "Sec-WebSocket-Protocol": protocols } : {}),
    };
    const req = request(url, { headers, agent: false, timeout: 5_000 }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.once("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    req.once("timeout", () => req.destroy(new Error("Kernel handshake check timed out")));
    req.once("error", reject);
    req.end();
  });
}

export async function checkEmbeddedKernel(endpoint, expectedVersion, connect = connectWsClient) {
  const { mode, wsUrl, token } = endpoint;
  assert.equal(mode, "embedded");
  const url = new URL(wsUrl);
  assert.equal(url.protocol, "ws:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(/^[a-f\d]{64}$/i.test(token ?? ""), "embedded Kernel must supply a token");
  const wrongToken = (token[0] === "0" ? "1" : "0") + token.slice(1);
  const [missing, incorrect] = await Promise.all([
    handshakeStatus(wsUrl), handshakeStatus(wsUrl, `duya.v1, duya.auth.${wrongToken}`),
  ]);
  assert.equal(missing, 401, "Kernel must reject a connection without a token");
  assert.equal(incorrect, 401, "Kernel must reject a connection with a wrong token");

  let client;
  let cancelled = false;
  let timeout;
  try {
    const health = await Promise.race([
      (async () => {
        client = await connect(wsUrl, { token });
        if (cancelled) { client.close(); return; }
        return client.health();
      })(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Kernel health check timed out")), 8_000);
      }),
    ]);
    assert.equal(health.version, expectedVersion, "bundled Kernel version must match the package");
    assert.equal(health.protocol_version, "1");
    assert.ok(health.capabilities.includes("environment-first-v1"), "Kernel lacks the current actor runtime");
  } finally {
    cancelled = true;
    clearTimeout(timeout);
    client?.close();
  }
}
