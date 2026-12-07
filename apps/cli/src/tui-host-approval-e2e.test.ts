import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DuyaSessionClient } from "@duya/client";
import { connectClient } from "@duya-ai/client-sdk";
import { TuiController } from "./tui/shells/session/controller.js";

const kernel = fileURLToPath(new URL("../../../kernel/target/debug/duya-kerneld", import.meta.url));
const fixture = fileURLToPath(new URL("../../../kernel/scripts/fixtures/egress-actor.mjs", import.meta.url));

describe.skipIf(process.platform !== "linux" || !fs.existsSync(kernel))("TUI live Host approval", () => {
  it("requires explicit Host selection and a separate approval for an allowed Exec", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "duya-host-approval-"));
    fs.mkdirSync(path.join(root, "workspace"));
    const workspace = path.join(root, "workspace");
    const socket = path.join(root, "kernel.sock");
    const marker = path.join(root, "host-marker");
    const daemon = spawn(kernel, ["serve", "--data-dir", path.join(root, "data"), "--socket", socket],
      { stdio: "ignore" });
    const done = once(daemon, "exit");
    let client: Awaited<ReturnType<typeof connectClient>> | undefined;
    let controller: TuiController | undefined;
    try {
      await expect.poll(() => fs.existsSync(socket), { timeout: 5000 }).toBe(true);
      client = await connectClient(socket);
      await client.harnesses.register("host-test", {
        type: "command", program: process.execPath,
        args: [fixture, path.join(root, "harness-error")], cwd: null, env: {},
      });
      controller = new TuiController({
        sessions: new DuyaSessionClient(client), cwd: workspace, harnessName: "host-test",
        grants: [{ resource_pattern: "/process", actions: ["run"], policy: "allow", constraints: {}, expires_at_ms: null }],
      });
      await controller.init();
      const original = controller.getActiveSession()!.actorId;
      await controller.handleInputLine("/new host");
      expect(controller.getActiveSession()!.actorId).toBe(original);
      expect(controller.getUiState().notice).toContain("no OS sandbox");
      await controller.handleInputLine("/new host CONFIRM");
      const actorId = controller.getActiveSession()!.actorId;
      expect(actorId).not.toBe(original);
      expect((await client.actors.get(actorId)).actor.environment?.profile).toBe("host");
      await client.channels.send({
        actor_id: actorId, payload: { script: `printf approved > '${marker}'` },
        priority: "normal", idempotency_key: "host-effect",
      });
      await expect.poll(() => controller!.getActiveProjection().pendingTraps.length, { timeout: 8000 }).toBe(1);
      expect(fs.existsSync(marker)).toBe(false);
      await controller.handleInputLine("/approve");
      await expect.poll(() => fs.existsSync(marker), { timeout: 8000 }).toBe(true);
      expect(fs.readFileSync(marker, "utf8")).toBe("approved");
    } finally {
      await controller?.dispose();
      client?.close();
      daemon.kill("SIGTERM");
      await done;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);
});
