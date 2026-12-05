import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DuyaSessionClient } from "@duya/client";
import { connectClient } from "@duya/client-sdk";
import { TuiController } from "./tui/shells/session/controller.js";

const kernel = fileURLToPath(new URL("../../../kernel/target/debug/duya-kerneld", import.meta.url));
const fixture = fileURLToPath(new URL("../../../kernel/scripts/fixtures/egress-actor.mjs", import.meta.url));

describe.skipIf(process.env.DUYA_LIVE_EGRESS_TEST !== "1")("TUI /new dev live egress", () => {
  it("enforces the broker and filesystem boundary through the real daemon", async () => {
    const root = fs.mkdtempSync("/var/tmp/duya-egress-e2e-");
    const cwd = path.join(root, "repo");
    const home = path.join(root, "private");
    const socket = path.join(root, "kernel.sock");
    const harnessError = path.join(root, "harness-error");
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(home, ".ssh", "marker"), "not-readable");
    fs.writeFileSync(path.join(root, "outside.txt"), "not-readable");
    const daemon = spawn(kernel, ["serve", "--data-dir", path.join(root, "data"), "--socket", socket, "--log-level", "debug"],
      { env: { ...process.env, HOME: home, AMBIENT_PLAIN_VALUE: "host-only", OPENAI_API_KEY: "fixture-credential" },
        stdio: ["ignore", "pipe", "pipe"] });
    const done = once(daemon, "exit");
    let logs = "";
    daemon.stdout.on("data", data => { logs += String(data); });
    daemon.stderr.on("data", data => { logs += String(data); });
    let client: Awaited<ReturnType<typeof connectClient>> | undefined;
    let controller: TuiController | undefined;
    const tempSockets = () => fs.readdirSync("/tmp").filter(name => name.startsWith("duya-egress-")).sort();
    try {
      await expect.poll(() => fs.existsSync(socket), { timeout: 5000 }).toBe(true);
      client = await connectClient(socket);
      await client.harnesses.register("egress-test", {
        type: "command", program: process.execPath, args: [fixture, harnessError], cwd: null, env: {},
      });
      controller = new TuiController({
        sessions: new DuyaSessionClient(client), cwd, harnessName: "egress-test",
        grants: [{ resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: {}, expires_at_ms: null }],
      });
      await controller.init();
      const original = controller.getActiveSession()!.actorId;
      await controller.handleInputLine("/new dev");
      const actorId = controller.getActiveSession()!.actorId;
      expect(actorId).not.toBe(original);
      expect((await client.actors.get(actorId)).actor.environment?.overrides.network).toBe("proxy");
      const alreadyPresent = tempSockets();
      const results: Array<{ exit_code: number; stdout: string; stderr: string }> = [];
      const watcher = await client.journal.watch({
        actor_id: actorId, from_seq: 0, include_ephemeral: false, include_children: false,
      }, { onEvent(event) {
        if (event.event_type === "test.egress.result") results.push(event.payload as typeof results[number]);
      } });
      try {
        const script = [
          'test "$NO_PROXY" = localhost,127.0.0.1',
          'test "$HTTPS_PROXY" = "$HTTP_PROXY"',
          'test -z "${OPENAI_API_KEY+x}${AMBIENT_PLAIN_VALUE+x}${PLAIN_FLAG+x}${DUYA_INTERNAL_EGRESS_TOKEN+x}"',
          `test ! -r '${home}/.ssh/marker'`,
          `test ! -r '${root}/outside.txt'`,
          `if (echo forbidden > '${root}/outside-output') 2>/dev/null; then exit 90; fi`,
          'printf writable > /workspace/verified',
          "curl -fsS --max-time 12 https://registry.npmjs.org/is-number > /tmp/package.json",
          "grep -q 'is-number' /tmp/package.json",
          "curl -fsSI --max-time 10 http://registry.npmjs.org/is-number >/tmp/http",
          "grep -q 'HTTP/' /tmp/http",
          'if curl -fsS --max-time 4 https://example.com >/tmp/rejected 2>&1; then exit 91; fi',
          "grep -q '403' /tmp/rejected",
          'if curl -kfsS --max-time 4 https://1.1.1.1 >/tmp/ip-rejected 2>&1; then exit 92; fi',
          "grep -q '403' /tmp/ip-rejected",
          "if curl -fsS --noproxy '*' --connect-timeout 2 --max-time 3 https://1.1.1.1 >/tmp/direct 2>&1; then exit 93; fi",
          "if curl -fsS --noproxy '*' --connect-timeout 2 --max-time 3 https://registry.npmjs.org >/tmp/direct 2>&1; then exit 94; fi",
          "echo verified",
        ].join("\n");
        await client.channels.send({ actor_id: actorId, payload: { script }, priority: "normal", idempotency_key: "live" });
        await expect.poll(() => results.length || (fs.existsSync(harnessError) ? -1 : 0), { timeout: 12_000 }).toBe(1).catch(async error => {
          throw new Error(String(error) + "\n" + JSON.stringify(await client!.actors.get(actorId)) + "\n" + logs + (fs.existsSync(harnessError) ? fs.readFileSync(harnessError, "utf8") : ""));
        });
        expect(results[0], JSON.stringify(results[0]) + "\n" + logs).toMatchObject({ exit_code: 0, stdout: "verified\n" });
        expect(fs.readFileSync(path.join(cwd, "verified"), "utf8")).toBe("writable");
        expect(fs.existsSync(path.join(root, "outside-output"))).toBe(false);
        expect(logs).toContain("egress_denied");
        expect(logs).toContain("example.com");
        expect(logs).toContain(actorId);
        expect(logs).not.toContain("fixture-credential");
        expect(tempSockets()).toEqual(alreadyPresent);
      } finally {
        await watcher.unwatch();
      }
    } finally {
      await controller?.dispose();
      client?.close();
      daemon.kill("SIGTERM");
      await done;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 50_000);
});
