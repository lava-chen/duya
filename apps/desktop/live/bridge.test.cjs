"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { validateMedia, permitMedia, createFixture } = require("./bridge.cjs");

test("limits inputs and rejects extra authority fields or non-binary data", () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 1, 0xff, 0xd9]);
  assert.equal(validateMedia({ type: "frame", bytes: jpeg }).mimeType, "image/jpeg");
  assert.equal(validateMedia({ type: "frame", bytes: Uint8Array.from([0xff, 0xd8, 0, 0]) }), null);
  assert.equal(validateMedia({ type: "frame", bytes: jpeg, url: "http://localhost" }), null);
  assert.equal(validateMedia({ type: "audio", pcm16le: new Uint8Array(1280) }).pcm16le.length, 1280);
  assert.equal(validateMedia({ type: "audio", pcm16le: [0, 0] }), null);
  assert.equal(validateMedia({ type: "audio", pcm16le: new Uint8Array(129) }), null);
  assert.equal(validateMedia({ type: "audio", pcm16le: new Uint8Array(5000) }), null);
  assert.equal(validateMedia({ type: "text", text: "q".repeat(1001) }), null);
  assert.equal(validateMedia({ type: "text", text: "   " }), null);
});

test("limits frame backlog and audio overspeed independently", () => {
  const clock = new Map();
  assert.equal(permitMedia({ type: "frame" }, clock, 0), true);
  assert.equal(permitMedia({ type: "frame" }, clock, 500), false);
  assert.equal(permitMedia({ type: "frame" }, clock, 999), false);
  assert.equal(permitMedia({ type: "audio" }, clock, 500), true);
  assert.equal(permitMedia({ type: "audio" }, clock, 505), false);
  assert.equal(permitMedia({ type: "frame" }, clock, 1000), true);
});

test("fixture accepts text locally, closes pending iterator, and cannot reopen", async () => {
  const fixture = createFixture();
  const stream = fixture.events();
  const first = stream.next();
  await fixture.send({ type: "text", text: "model test" });
  assert.match((await first).value.text, /没有向模型或网络发送数据/);
  const pending = stream.next();
  await fixture.close();
  assert.deepEqual(await pending, { done: true });
  await assert.rejects(fixture.send({ type: "text", text: "x" }), /closed/);
});
