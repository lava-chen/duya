import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DuyaSessionClient } from "@duya/client";
import { connectClient } from "@duya-ai/client-sdk";
import { bindAutoReview } from "./commands/auto-review.js";
import { provisionAutoWorkspace } from "./commands/auto-workspace.js";
import { TuiController } from "./tui/shells/session/controller.js";

const kernel = fileURLToPath(new URL("../../../kernel/target/debug/duya-kerneld", import.meta.url));
const fixture = fileURLToPath(new URL("../../../kernel/scripts/fixtures/egress-actor.mjs", import.meta.url));

const modes = [
  ...(process.env.DUYA_LIVE_EGRESS_TEST === "1" ? ["dev" as const] : []),
  ...(process.env.DUYA_LIVE_AUTO_TEST === "1" ? ["auto" as const] : []),
];

describe.skipIf(modes.length === 0)("TUI live egress", () => {
  it.each(modes.length ? modes : ["dev" as const])("enforces /new %s through the real daemon", async mode => {
    const auto = mode === "auto";
    const runtime = process.env.DUYA_AUTO_RUNTIME ?? "podman";
    const root = fs.mkdtempSync("/var/tmp/duya-egress-e2e-");
    const cwd = path.join(root, "repo");
    const home = path.join(root, "private");
    const socket = path.join(root, "kernel.sock");
    const harnessError = path.join(root, "harness-error");
    fs.mkdirSync(cwd);
    if (auto) {
      const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args]);
      git("init", "-q");
      fs.writeFileSync(path.join(cwd, "tracked.txt"), "committed\n");
      git("add", "--", "tracked.txt");
      git("-c", "user.name=Duya Fixture", "-c", "user.email=fixture@invalid.example",
        "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture");
      fs.writeFileSync(path.join(cwd, "tracked.txt"), "uncommitted\n");
    }
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(home, ".ssh", "marker"), "not-readable");
    fs.writeFileSync(path.join(root, "outside.txt"), "not-readable");
    const daemon = spawn(kernel, ["serve", "--data-dir", path.join(root, "data"), "--socket", socket, "--log-level", "debug"],
      { env: { ...process.env, ...(auto ? {} : { HOME: home }), AMBIENT_PLAIN_VALUE: "host-only", OPENAI_API_KEY: "fixture-credential" },
        stdio: ["ignore", "pipe", "pipe"] });
    const done = once(daemon, "exit");
    let logs = "";
    daemon.stdout.on("data", data => { logs += String(data); });
    daemon.stderr.on("data", data => { logs += String(data); });
    let client: Awaited<ReturnType<typeof connectClient>> | undefined;
    let controller: TuiController | undefined;
    let isolated: string | undefined;
    const managedContainers = () => auto
      ? execFileSync(runtime, ["ps", "-a", "--format", "{{.Names}}"], { encoding: "utf8", timeout: 5000 })
        .split("\n").filter(name => name.startsWith("duya-oci-")).sort()
      : [];

    const tempSockets = () => fs.readdirSync("/tmp").filter(name => name.startsWith("duya-egress-")).sort();
    try {
      const containersBefore = managedContainers();
      await expect.poll(() => fs.existsSync(socket), { timeout: 5000 }).toBe(true);
      client = await connectClient(socket);
      await client.harnesses.register("egress-test", {
        type: "command", program: process.execPath, args: [fixture, harnessError], cwd: null, env: {},
      });
      controller = new TuiController({
        sessions: new DuyaSessionClient(client), cwd, harnessName: "egress-test",
        autoReview: bindAutoReview(client),
        provisionAutoWorkspace: async binding => {
          const result = await provisionAutoWorkspace(binding, { runtime });
          isolated = result.workspace.roots[0]?.path;
          return result;
        },
        grants: [
          { resource_pattern: "/process", actions: ["run"], policy: auto ? "ask" : "allow", constraints: {}, expires_at_ms: null },
          { resource_pattern: "/ext/mcp/*", actions: ["*"], policy: "allow", constraints: {}, expires_at_ms: null },
        ],
      });
      await controller.init();
      const original = controller.getActiveSession()!.actorId;
      await controller.handleInputLine(`/new ${mode}`);
      const actorId = controller.getActiveSession()!.actorId;
      expect(actorId, controller.getUiState().notice ?? "").not.toBe(original);
      if (auto) {
        expect((await client.actors.get(actorId)).actor.environment?.environment.kind).toBe("managed_container");
        const { grants } = await client.resources.grants(actorId);
        expect(grants.find(item => item.resource_pattern === "/process")?.policy).toBe("allow");
        expect(grants.find(item => item.resource_pattern === "/ext/mcp/*")?.policy).toBe("ask");
        expect(fs.readFileSync(path.join(isolated!, "tracked.txt"), "utf8")).toBe("committed\n");
      }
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
          'test -z "${OPENAI_API_KEY+x}${AMBIENT_PLAIN_VALUE+x}${PLAIN_FLAG+x}${DUYA_EGRESS_UPSTREAM_PROXY+x}${DUYA_INTERNAL_EGRESS_TOKEN+x}"',
          `test ! -r '${home}/.ssh/marker'`,
          `test ! -r '${root}/outside.txt'`,
          `if (echo forbidden > '${root}/outside-output') 2>/dev/null; then exit 90; fi`,
          ...(auto ? [
            'test ! -e /workspace/.git',
            `test ! -e '${cwd}/.git'`,
            "grep -qx committed /workspace/tracked.txt",
            "echo reviewed-result > /workspace/tracked.txt",
          ] : []),
          'printf writable > /workspace/verified',
          "curl -fsS --max-time 12 https://registry.npmjs.org/is-number/latest > /tmp/package.json",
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
        expect(results[0], JSON.stringify(results[0]) + "\n" + logs).toMatchObject({ exit_code: 0, stdout: "verified\n", sandbox: { backend: auto ? runtime : "bwrap", sandboxed: true } });
        expect(fs.readFileSync(path.join(isolated ?? cwd, "verified"), "utf8")).toBe("writable");
        if (auto) {
          expect(fs.existsSync(path.join(cwd, "verified"))).toBe(false);
          expect(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8")).toBe("uncommitted\n");
          expect(managedContainers()).toEqual(containersBefore);
        }
        expect(fs.existsSync(path.join(root, "outside-output"))).toBe(false);
        expect(logs).toContain("egress_denied");
        expect(logs).toContain("example.com");
        expect(logs).toContain(actorId);
        expect(logs).not.toContain("fixture-credential");
        expect(tempSockets()).toEqual(alreadyPresent);
        if (auto) {
          const id = path.basename(isolated!);
          await controller.handleInputLine("/auto list");
          expect(controller.getAutoReviewScreen()?.lines.join("\n")).toContain(id);
          await controller.handleInputLine("/auto review");
          expect(controller.getAutoReviewScreen()?.result?.diff).toContain("+reviewed-result");
          await controller.handleInputLine("/auto apply");
          const first = controller.getAutoReviewScreen()?.pending;
          expect(first, controller.getUiState().notice ?? "").toBeDefined();
          const digest = controller.getAutoReviewScreen()!.result!.digest;
          await expect(client.workspaceAuto.consumeApply({ trap_id: first!.trapId, workspace_id: id, digest })).rejects.toThrow();
          expect(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8")).toBe("uncommitted\n");
          await controller.handleInputLine("/approve");
          expect(controller.getUiState().notice).toContain("uncommitted changes");
          expect(fs.existsSync(isolated!)).toBe(true);
          await expect(client.workspaceAuto.consumeApply({ trap_id: first!.trapId, workspace_id: id, digest })).rejects.toThrow();
          await controller.handleInputLine("/auto patch");
          expect(controller.getUiState().notice).toContain(digest + ".patch");
          fs.writeFileSync(path.join(cwd, "tracked.txt"), "committed\n");
          await controller.handleInputLine("/auto apply");
          await controller.handleInputLine("/deny");
          expect(controller.getUiState().notice).toContain("declined");
          expect(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8")).toBe("committed\n");
          fs.symlinkSync(path.join(cwd, "tracked.txt"), path.join(isolated!, "link-fixture"));
          await controller.handleInputLine("/auto review");
          expect(controller.getUiState().notice).toContain("refuses symlinks");
          fs.rmSync(path.join(isolated!, "link-fixture"));
          fs.mkdirSync(path.join(isolated!, ".git", "hooks"), { recursive: true });
          fs.writeFileSync(path.join(isolated!, ".git", "hooks", "fixture"), "inert marker");
          await controller.handleInputLine("/auto review");
          expect(controller.getUiState().notice).toContain("protected or invalid pathname");
          fs.rmSync(path.join(isolated!, ".git"), { recursive: true });
          await controller.handleInputLine("/auto review");
          await controller.handleKey({ name: "a", sequence: "a" });
          expect(controller.getAutoReviewScreen()?.pending, controller.getUiState().notice ?? "").toBeDefined();
          await controller.handleKey({ name: "y", sequence: "y" });
          expect(controller.getUiState().notice).toContain("Applied the approved patch");
          expect(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8")).toBe("reviewed-result\n");
          expect(fs.readFileSync(path.join(cwd, "verified"), "utf8")).toBe("writable");
          expect(fs.existsSync(isolated!)).toBe(false);
          expect(managedContainers()).toEqual(containersBefore);
          expect(tempSockets()).toEqual(alreadyPresent);
        }
      } finally {
        await watcher.unwatch();
      }
    } finally {
      await controller?.dispose();
      client?.close();
      daemon.kill("SIGTERM");
      await done;
      if (isolated) {
        fs.rmSync(isolated, { recursive: true, force: true });
        fs.rmSync(path.join(path.dirname(path.dirname(isolated)), "auto-review", path.basename(isolated)), { recursive: true, force: true });
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 50_000);
});
