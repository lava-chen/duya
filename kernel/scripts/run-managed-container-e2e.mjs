// Explicit, opt-in integration test. Requires rootless Podman or Docker, a
// trusted local image with coreutils, shell, curl and compatible libc, and egress.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const image = process.env.DUYA_MANAGED_TEST_IMAGE;
assert.match(image ?? "", /^sha256:[a-f0-9]{64}$/, "Set DUYA_MANAGED_TEST_IMAGE to an installed immutable image ID");
const runtime = process.env.DUYA_MANAGED_TEST_RUNTIME ?? "podman";
assert.ok(["podman", "docker"].includes(runtime));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "duya-managed-e2e-"));
const base = path.join(os.homedir(), ".duya", "auto-workspaces");
await fs.mkdir(base, { mode: 0o700, recursive: true });
const socket = path.join(temp, "kernel.sock");
const dataDir = path.join(temp, "data");
await fs.mkdir(dataDir, { mode: 0o700 });
const { DUYA_EGRESS_UPSTREAM_PROXY: upstreamProxy, DUYA_AUTO_IMAGE: _autoImage, ...daemonEnv } = process.env;
await fs.writeFile(path.join(dataDir, "execution.json"), JSON.stringify({
  egress: { upstreamProxy },
  auto: { image },
}), { mode: 0o600 });
const hostOnly = path.join(temp, "host-only");
await fs.writeFile(hostOnly, "outside");
let logs = "";
function startDaemon() {
  const process = spawn(fileURLToPath(new URL("../target/debug/duya-kerneld", import.meta.url)),
    ["serve", "--data-dir", dataDir, "--socket", socket], {
      env: { ...daemonEnv, OPENAI_API_KEY: "outside-credential", AMBIENT_PLAIN: "outside-value" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  process.stdout.on("data", data => { logs += String(data); });
  process.stderr.on("data", data => { logs += String(data); });
  return { process, exited: once(process, "exit") };
}
let daemon = startDaemon();
const actorIds = new Set();
const workspaces = [];
let client;
function engine(...args) {
  return execFileSync(runtime, args, { timeout: 5000, encoding: "utf8" }).trim();
}
function containers(actorId) {
  return engine("ps", "-aq", "--filter", `label=io.duya.actor=${actorId}`).split("\n").filter(Boolean);
}
async function until(check, label, timeout = 8000) {
  for (let end = Date.now() + timeout; Date.now() < end;) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}\n${logs}`);
}
async function exists(p) {
  return fs.access(p).then(() => true, () => false);
}
async function run(payload, name, seed) {
  const workspace = await fs.mkdtemp(path.join(base, "auto-managed-e2e-"));
  workspaces.push(workspace);
  if (seed) await fs.writeFile(path.join(workspace, seed), "excluded-content");
  const { actor_id: actorId } = await client.actors.spawn({
    harness_spec: { type: "template", name: "managed-fixture" },
    mounts: [],
    grants: ["/fs", "/process", "/net"].map(resource_pattern => ({
      resource_pattern, actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null,
    })),
    environment: {
      environment: { kind: "managed_container", runtime, id: `oci:${name}`, image },
      workspace: { roots: [{ path: workspace, mode: "read_write" }], cwd: workspace, alias: "/workspace" },
      profile: "workspace",
      overrides: { network: "proxy", network_hosts: ["registry.npmjs.org"], deny_read: ["**/.env", "**/.env.*", "**/prohibited-by-custom-rule.txt"] },
    },
    idempotency_key: name,
  });
  actorIds.add(actorId);
  const events = new Map();
  const watcher = await client.journal.watch({
    actor_id: actorId, from_seq: 0, include_ephemeral: false, include_children: false,
  }, { onEvent(event) { events.set(event.event_type, event.payload); } });
  await client.channels.send({
    actor_id: actorId, payload: { ...payload, outside: hostOnly }, priority: "normal", idempotency_key: name,
  });
  return { actorId, workspace, watcher, events };
}
async function activeBroker(actorId) {
  const id = await until(() => containers(actorId)[0], "running container to inspect");
  const mounts = JSON.parse(engine("inspect", "--format", "{{json .Mounts}}", id));
  const mount = mounts.find(m => m.Destination === "/run/duya-egress");
  assert.ok(mount);
  assert.equal(mount.RW, false);
  assert.equal((await fs.stat(mount.Source)).mode & 0o777, 0o700);
  return mount.Source;
}
try {
  client = await until(async () => {
    try { return await connectClient(socket); } catch { return null; }
  }, "Kernel ready");
  await client.harnesses.register("managed-fixture", {
    type: "command", program: process.execPath, cwd: null, env: {},
    args: [fileURLToPath(new URL("./fixtures/managed-container.mjs", import.meta.url))],
  });

  const shell = [
    'test -z "${OPENAI_API_KEY+x}${AMBIENT_PLAIN+x}${DUYA_INTERNAL_EGRESS_TOKEN+x}"',
    // /proc verifies the effective flags independently of CLI inspect formatting.
    "test \"$(grep -Ec '^Cap(Bnd|Eff):[[:space:]]+0+$' /proc/self/status)\" = 2",
    "grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status",
    "test ! -e /workspace/.git",
    `test ! -e '${hostOnly}'`,
    "test ! -S /run/podman/podman.sock",
    "test ! -S /var/run/docker.sock",
    'test "$NO_PROXY" = localhost,127.0.0.1',
    "echo started > /workspace/started",
    "for step in 1 2 3 4 5 6 7 8; do test ! -f /workspace/proceed || break; sleep 1; done",
    "curl -fsS --max-time 6 https://registry.npmjs.org/is-number/latest >/tmp/registry.json",
    "test -s /tmp/registry.json",
    "if curl -fsS --max-time 3 https://example.com >/tmp/denied 2>&1; then exit 101; fi",
    "grep -q 403 /tmp/denied",
    "if curl -kfsS --max-time 3 https://1.1.1.1 >/tmp/ip-denied 2>&1; then exit 102; fi",
    "grep -q 403 /tmp/ip-denied",
    "if curl -kfsS --max-time 3 --noproxy '*' https://1.1.1.1 >/tmp/direct 2>&1; then exit 103; fi",
    "echo changed > /workspace/result",
  ].join("\n");
  const normal = await run({ script: shell }, "positive");
  await until(() => exists(path.join(normal.workspace, "started")), "container workspace write");
  const normalBroker = await activeBroker(normal.actorId);
  await fs.writeFile(path.join(normal.workspace, "proceed"), "");
  const result = await until(() => normal.events.get("test.managed.result"), "process result", 21000);
  assert.equal(result.exit_code, 0, JSON.stringify(result));
  assert.equal(result.hostReadDenied, true);
  assert.equal(await fs.readFile(path.join(normal.workspace, "result"), "utf8"), "changed\n");
  assert.equal(await fs.readFile(hostOnly, "utf8"), "outside");
  await until(async () => !(await exists(normalBroker)) && containers(normal.actorId).length === 0, "success cleanup");
  await normal.watcher.unwatch();

  for (const [name, forbidden] of [["dot-env", ".env"], ["custom-deny", "prohibited-by-custom-rule.txt"]]) {
    const denied = await run({ action: "expect-denied", script: "echo unexpected >/workspace/should-not-run" }, name, forbidden);
    const outcome = await until(() => denied.events.get("test.managed.result"), "denied-path fail-closed result");
    assert.match(outcome.error, /workspace contains a path denied by the sandbox policy/);
    assert.equal(await exists(path.join(denied.workspace, "should-not-run")), false);
    assert.equal(containers(denied.actorId).length, 0);
    await denied.watcher.unwatch();
  }

  const requested = await run({ action: "approve" }, "approval");
  const pending = await until(() => requested.events.get("test.managed.approval"), "forced host approval");
  assert.equal(pending.effect_status, "trap_pending");
  assert.ok(pending.trap_id);
  await requested.watcher.unwatch();

  const stopped = await run({ script: "echo running >/workspace/started; sleep 22" }, "cancel");
  await until(() => exists(path.join(stopped.workspace, "started")), "cancellable command");
  const abandonedBroker = await activeBroker(stopped.actorId);
  await client.actors.cancel(stopped.actorId, "managed cleanup test");
  await until(async () => !(await exists(abandonedBroker)) && containers(stopped.actorId).length === 0, "cancel cleanup", 12000);
  await stopped.watcher.unwatch();
  const crashed = await run({ script: "echo running >/workspace/started; sleep 22" }, "daemon-crash");
  await until(() => exists(path.join(crashed.workspace, "started")), "command before daemon crash");
  const crashedBroker = await activeBroker(crashed.actorId);
  daemon.process.kill("SIGKILL");
  await daemon.exited;
  client.close();
  daemon = startDaemon();
  client = await until(async () => {
    try { return await connectClient(socket); } catch { return null; }
  }, "restarted Kernel");
  await until(async () => !(await exists(crashedBroker)) && containers(crashed.actorId).length === 0,
    "daemon crash cleanup", 8500);
  assert.equal(await fs.readFile(hostOnly, "utf8"), "outside");
  console.log(`Managed ${runtime} E2E passed: egress, isolation, approvals, and success/cancel/daemon-crash cleanup.`);
} finally {
  client?.close();
  daemon.process.kill("SIGTERM");
  await Promise.race([daemon.exited, delay(2000)]);
  for (const actorId of actorIds) for (const id of containers(actorId)) {
    engine("rm", "-f", id);
  }
  for (const dir of [...workspaces, temp]) await fs.rm(dir, { recursive: true, force: true });
}
