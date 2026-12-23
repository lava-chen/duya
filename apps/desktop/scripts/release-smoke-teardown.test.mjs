import assert from "node:assert/strict";
import test from "node:test";
import { finishReleaseSmoke } from "./release-smoke-teardown.mjs";

test("normal close precedes cleanup and both phases are recorded", async () => {
  const log = [];
  const child = { pid: 100, exitCode: null, signalCode: null };
  await finishReleaseSmoke({
    app: { process: () => child, close: async () => { child.exitCode = 0; } },
    removeProfile: async () => { assert.equal(child.exitCode, 0); },
    log: line => log.push(line),
  });
  assert.match(log[1], /OK: Playwright Electron close.*exit=0/);
  assert.match(log[3], /OK: remove isolated profile/);
});

test("hanging close identifies the phase without deleting a live profile", async () => {
  const log = [];
  await assert.rejects(finishReleaseSmoke({
    app: { process: () => ({ pid: 101, exitCode: null, signalCode: null }), close: () => new Promise(() => {}) },
    removeProfile: () => assert.fail("removed a profile while Electron was alive"),
    timeoutMs: 25, log: line => log.push(line),
  }), /Playwright Electron close timed out/);
  assert.match(log.at(-1), /FAIL: Playwright Electron close.*pid=101.*exit=none/);
});

test("signal termination does not count as a normal quit", async () => {
  await assert.rejects(finishReleaseSmoke({
    app: { process: () => ({ pid: 102, exitCode: null, signalCode: "SIGKILL" }), close: async () => {} },
    removeProfile: () => assert.fail("not a successful app close"), log: () => {},
  }), /did not exit normally.*SIGKILL/);
});

test("profile cleanup timeout is reported apart from a completed close", async () => {
  const log = [];
  await assert.rejects(finishReleaseSmoke({
    app: { process: () => ({ pid: 103, exitCode: 0, signalCode: null }), close: async () => {} },
    removeProfile: () => new Promise(() => {}),
    timeoutMs: 25, log: line => log.push(line),
  }), /remove isolated profile timed out/);
  assert.match(log[1], /OK: Playwright Electron close/);
  assert.match(log[3], /FAIL: remove isolated profile/);
});
