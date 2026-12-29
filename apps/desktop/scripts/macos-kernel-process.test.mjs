import assert from "node:assert/strict";
import test from "node:test";
import { hasFixtureProviderSocket, ownedMacKernel, probeMacKernel } from "./macos-kernel-process.mjs";

const ownerPid = 47;
const kernelPath = "/private/tmp/qa dm/Test Applications/DUYA.app/Contents/Resources/bin/duya-kerneld";
const data = "/tmp/duya-mac-coding.ABCD/data";
const command = `${kernelPath} serve --data-dir ${data} --socket ${data}/kernel.sock --ws-listen 127.0.0.1:0 --ws-token-stdin`;

function fixture(rows) {
  return async args => {
    if (!args.includes("-p")) return [...rows.keys()].map(pid => `  ${pid}  ${rows.get(pid)[0]}`).join("\n");
    const found = rows.get(Number(args[args.indexOf("-p") + 1]));
    return found ? `  ${found[1]}   ${found[2]}\n` : "";
  };
}

test("trusts only the exact installed executable and exact test argv under this Electron parent", async () => {
  const calls = [];
  const rows = new Map([
    [77, [5, 5, command]],
    [78, [47, 5, command]],
    [79, [47, 47, command.replace("/data --socket", "/data-longer --socket")]],
    [80, [47, 47, `${command} --other`]],
    [81, [47, 47, command.replace(kernelPath, "/elsewhere/kernel")]],
    [82, [47, 47, command]],
  ]);
  const ps = fixture(rows);
  assert.equal(await ownedMacKernel({ ownerPid, data, kernelPath, psOutput: args => {
    calls.push(args);
    return ps(args);
  } }), 82);
  assert.ok(!calls.some(args => args.includes("77")), "Never look up argv of unrelated parents");
});

test("fails closed on ambiguity and passes zero signals", async () => {
  const rows = new Map([[82, [47, 47, command]], [83, [47, 47, command]]]);
  await assert.rejects(probeMacKernel({ ownerPid, data, kernelPath, kill: true, psOutput: fixture(rows),
    sendSignal: () => assert.fail("must not signal an ambiguous match") }), /More than one/);
});

test("rechecks identity, force-closes only the matched child, and waits for it to disappear", async () => {
  const rows = new Map([[82, [47, 47, command]], [83, [5, 5, command]]]);
  const signals = [];
  const params = { ownerPid, data, kernelPath, psOutput: fixture(rows) };
  assert.equal(await probeMacKernel({ ...params, kill: true, sendSignal: (pid, signal) => {
    signals.push([pid, signal]);
    rows.delete(pid);
  } }), 82);
  assert.deepEqual(signals, [[82, "SIGKILL"]]);
  assert.equal(await probeMacKernel(params), null);
});

test("never signals after the process identity changes between probes", async () => {
  const rows = new Map([[82, [47, 47, command]]]);
  const ps = fixture(rows);
  let childReads = 0;
  await assert.rejects(probeMacKernel({ ownerPid, data, kernelPath, kill: true,
    psOutput: args => {
      if (args.includes("-p") && ++childReads === 2) rows.set(82, [47, 5, command]);
      return ps(args);
    }, sendSignal: () => assert.fail("must not signal a replacement") }), /identity changed/);
});


test("detached worker cleanup matches the exact socket path, not PID metadata alone", () => {
  const paths = ["/tmp/scope/model-provider.sock", "/private/tmp/scope/model-provider.sock"];
  assert.equal(hasFixtureProviderSocket("p99\nf8\nn/private/tmp/scope/model-provider.sock\n", paths), true);
  for (const fields of ["", "p99\nf8\nn/private/tmp/other/model-provider.sock\n",
    "p99\nf8\nn/tmp/scope/model-provider.sock.other\n", "n->/tmp/scope/model-provider.sock\n"]) {
    assert.equal(hasFixtureProviderSocket(fields, paths), false);
  }
});
