import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createLocalWorkspaceBinding, DuyaSessionClient } from "@duya/client";
import { connectWsClient } from "@duya/client-sdk/ws";
import { createWebServer } from "../dist/server/main.js";
import manifest from "@duya/agent-coding/duya-plugin.json" with { type: "json" };

const root = await mkdtemp(join(tmpdir(), "duya-web-smoke-"));
const data = join(root, "data");
const workspace = join(root, "workspace");
const token = randomBytes(32).toString("hex");
const server = createWebServer();
let daemon;
let browser;
let kernel;

try {
  await mkdir(workspace);
  await writeFile(join(workspace, "example.txt"), "browser workspace preview");
  await writeFile(join(root, "outside.txt"), "outside workspace");
  await symlink(join(root, "outside.txt"), join(workspace, "outside-link.txt"));
  for (const target of ["web", "desktop"]) {
    const dir = join(data, "plugins", target);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "duya-plugin.json"), JSON.stringify({
      id: target, name: target + " fixture", contributes: { ui: { entry: "index.html", targets: [target] } },
    }));
    await writeFile(join(dir, "index.html"), "<h1>Isolated plugin</h1>");
  }
  const binary = process.env.DUYA_KERNEL_BIN ?? fileURLToPath(new URL("../../../kernel/target/debug/duya-kerneld", import.meta.url));
  daemon = spawn(binary, ["serve", "--data-dir", data, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin"], {
    stdio: ["pipe", "ignore", "inherit"],
  });
  daemon.stdin.end(token);
  let endpoint;
  for (let attempt = 0; attempt < 100 && !endpoint; attempt++) {
    try { endpoint = JSON.parse(await readFile(join(data, "kernel-endpoint.json"), "utf8")); }
    catch { await setTimeout(50); }
  }
  assert.ok(endpoint, "Kernel should publish its protected endpoint");
  kernel = await connectWsClient(endpoint.wsUrl, { token });
  const session = new DuyaSessionClient(kernel);
  const actor = await session.createSession({
    harnessSpec: { type: "template", name: manifest.agent.harnessName },
    protocol: manifest.agent.protocol.id,
    traits: manifest.agent.protocol.traits,
    mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_only" }],
    environment: createLocalWorkspaceBinding(workspace),
  });
  await assert.rejects(session.readWorkspaceFile(actor.actor_id, "../outside.txt"));
  await assert.rejects(session.readWorkspaceFile(actor.actor_id, "outside-link.txt"));

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  browser = await chromium.launch({ executablePath: process.env.DUYA_CHROME });
  const page = await browser.newPage({ locale: "en-US" });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByRole("button", { name: "Connect to Kernel" }).click();
  await page.getByRole("button", { name: "Configure" }).click();
  await page.getByLabel("WebSocket address").fill(endpoint.wsUrl);
  await page.getByLabel("Connection token").fill(token);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByText(/Kernel connected/).waitFor();
  await page.getByRole("complementary", { name: "Workbench navigation" }).getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Open web fixture" }).click();
  await page.frameLocator('iframe[title="web fixture"]').getByRole("heading", { name: "Isolated plugin" }).waitFor();
  await page.getByRole("button", { name: "App menu", exact: true }).click();
  const go = page.getByRole("menuitem", { name: "Go", exact: true });
  await go.focus();
  await go.press("ArrowRight");
  await page.getByRole("menuitem", { name: "Harness library", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Open desktop fixture" }).count(), 0);
  await page.getByRole("button", { name: "Open Coding" }).click();
  await page.getByRole("region", { name: "Coding workspace" }).waitFor();
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await page.getByRole("button", { name: "example.txt" }).click();
  await page.getByText("browser workspace preview").waitFor();
  assert.deepEqual(errors, []);
  process.stdout.write("Web smoke passed: authenticated Kernel, plugin isolation and workspace preview.\n");
} finally {
  kernel?.close();
  await browser?.close();
  server.close();
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGINT");
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}
