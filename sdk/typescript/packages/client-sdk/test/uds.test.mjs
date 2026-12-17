import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectClient } from "../index.mjs";

test("UDS reads split UTF-8, multiple replies and trailing fragments", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "duya-uds-"));
  const path = join(dir, "test.sock");
  const server = createServer();
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, "listening");
  const connection = once(server, "connection");
  const client = await connectClient(path);
  const [peer] = await connection;
  t.after(() => { client.close(); peer.destroy(); });
  const replies = Promise.all([client.health(), client.health(), client.health()]);
  const frame = (id, result) => JSON.stringify({ frame: "reply", id: "cl_" + id, ok: true, result }) + "\n";
  const large = "测".repeat(300000);
  const bytes = Buffer.from(frame(1, large) + "\n" + frame(2, 2) + frame(3, 3));
  peer.write(bytes.subarray(0, bytes.indexOf("测") + 1));
  peer.write(bytes.subarray(bytes.indexOf("测") + 1, -5));
  peer.write(bytes.subarray(-5));
  assert.deepEqual(await replies, [large, 2, 3]);
});
