/** Exercise the installed Desktop product, not an unpacked build or dev harness. */
import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { connectWsClient } from "../../../sdk/typescript/packages/client-sdk/ws.mjs";
import { checkEmbeddedKernel } from "./check-embedded-kernel.mjs";

const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
export async function smokeInstalledCoding({ executable, root, platformLabel, processProbe, cleanupProvider, isolateUnixHome = false }) {
  const data = join(root, "data");
  const workspace = join(root, "workspace");
  const calls = [];
  const modelId = "release-test";
  const prompt = "Reply with the Desktop release smoke marker.";
  const marker = "DUYA_INSTALLED_DESKTOP_CODING_OK";
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(DUYA_|OPENAI_|ANTHROPIC_)/i.test(key)));
  Object.assign(env, { DUYA_DATA_ROOT: data, DUYA_MODEL_NAME: modelId, DUYA_MODEL_PROTOCOL: "openai",
    DUYA_MODEL_API_KEY: "fixture-only", NO_PROXY: "127.0.0.1,localhost" });
  const model = createServer(async (req, res) => {
    try {
      const body = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 2_000_000) { res.writeHead(413).end(); return; }
        body.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(body).toString("utf8"));
      const matching = req.method === "POST" && req.url === "/v1/chat/completions" &&
        input.model === modelId && JSON.stringify(input.messages.at(-1)).includes(prompt);
      calls.push({ method: req.method, route: req.url, model: input.model, matching });
      if (!matching) { res.writeHead(400).end(); return; }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const [delta, finish_reason] of [[{ role: "assistant", content: marker }, null], [{}, "stop"]]) {
        const event = { id: "desktop-release-qa", object: "chat.completion.chunk", model: modelId,
          choices: [{ index: 0, delta, finish_reason }] };
        res.write("data: " + JSON.stringify(event) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  let app, client;
  let ownerPid;
  const processId = (kill = false) => processProbe({ data, ownerPid, kill });
  async function launch() {
    app = await _electron.launch({ executablePath: executable,
      args: [`--user-data-dir=${join(root, "profile")}`, "--lang=en-US"], env, timeout: 30_000 });
    ownerPid = app.process().pid;
    const page = await app.firstWindow();
    await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding",
      { timeout: 30_000 });
    const endpoint = await page.evaluate(() => window.duyaHost.kernel.getEndpoint());
    await checkEmbeddedKernel(endpoint, manifest.duya.kernelVersion);
    client = await connectWsClient(endpoint.wsUrl, { token: endpoint.token });
    return page;
  }
  const expectedCalls = [{ method: "POST", route: "/v1/chat/completions", model: modelId, matching: true }];

  try {
    await mkdir(data);
    await mkdir(workspace);
    if (isolateUnixHome) {
      const home = join(root, "home");
      await mkdir(home);
      Object.assign(env, { HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"), XDG_CACHE_HOME: join(home, ".cache") });
    }
    await new Promise((ok, fail) => { model.once("error", fail); model.listen(0, "127.0.0.1", ok); });
    env.DUYA_MODEL_BASE_URL = `http://127.0.0.1:${model.address().port}/v1`;
    const page = await launch();
    let rendererErrors = 0;
    page.on("pageerror", () => { rendererErrors++; });
    // The native picker returns the disposable folder. No host or model path is mocked.
    await app.evaluate(({ dialog }, dir) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] }); }, workspace);
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await page.getByRole("button", { name: "Workspace", exact: true }).click();
    await page.getByRole("menuitem", { name: /Open folder/ }).click();
    await expect(page.getByRole("button", { name: "Workspace", exact: true })).toHaveText("workspace");
    const trust = page.getByRole("dialog", { name: "Trust this folder?" })
      .getByRole("button", { name: "Trust this folder", exact: true });
    if (await trust.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) await trust.click();
    await page.getByRole("textbox", { name: "Message input" }).fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    if (await trust.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) await trust.click();
    try {
      await expect(page.getByText(marker, { exact: true })).toBeVisible({ timeout: 45_000 });
    } catch (error) {
      // This is a disposable test: log only classifications, never raw journal or credentials.
      const diagnostics = await Promise.race([
        (async () => {
          const [resources, actors] = await Promise.all([client.resources.list("/models/"), client.actors.list({ limit: 10 })]);
          const coding = actors.actors.filter(row => row.metadata?.protocol === "duya.coding/v1");
          const entries = await Promise.all(coding.map(actor => client.actors.entries({ actor_id: actor.id ?? actor.actor_id, after_seq: 0, limit: 30 })));
          return { completeRoutes: resources.resources.filter(row => row.action === "complete").length,
            codingActors: coding.length, journalKinds: entries.flatMap(row => row.entries.map(entry => entry.kind)) };
        })().catch(() => ({ probe: "unavailable" })),
        new Promise(resolve => { const timer = setTimeout(() => resolve({ probe: "timeout" }), 3000); timer.unref(); }),
      ]);
      console.error("Installed Coding evidence:", JSON.stringify({ ...diagnostics, rendererErrors,
        fixtureRequests: calls.length, matchedFixtureRequests: calls.filter(row => row.matching).length }));
      throw error;
    }

    let actorId;
    const hasFirstTurn = async id => (await client.actors.entries({ actor_id: id, after_seq: 0, limit: 100 }))
      .entries.some(row => row.kind === "conversation.assistant_turn" && JSON.stringify(row.data).includes(marker));
    await expect.poll(async () => {
      const rows = (await client.actors.list({ limit: 100 })).actors;
      const actor = rows.find(row => row.metadata?.protocol === "duya.coding/v1");
      actorId = actor?.id ?? actor?.actor_id;
      return !!actorId && await hasFirstTurn(actorId);
    }, { timeout: 15_000 }).toBe(true);
    assert.deepEqual(calls, expectedCalls);
    console.log(`PASS: installed ${platformLabel} Desktop rendered and durably recorded the fixture Coding response`);

    const original = await processId();
    assert.ok(original, "Could not identify the app's installed Kernel");
    assert.equal(await processId(true), original);
    client.close();
    client = undefined;
    await app.close();
    app = undefined;
    assert.equal(await processId(), null, "Original Desktop instance did not release its Kernel");

    await launch();
    const restarted = await processId();
    assert.ok(restarted && restarted !== original, "Desktop did not start a replacement Kernel");
    assert.ok(await hasFirstTurn(actorId), "Recorded response unavailable to Desktop after force-kill restart");
    assert.deepEqual(calls, expectedCalls, "Restoring completed history replayed the model request");
    console.log(`PASS: installed ${platformLabel} Desktop recovered the same Coding actor after force-kill without replay`);
  } finally {
    client?.close();
    try { await app?.close(); } finally {
      try {
        if (ownerPid) {
          await processId(true);
          await cleanupProvider?.(data);
        }
      } finally {
        if (model.listening) {
          model.closeAllConnections();
          await new Promise(ok => model.close(ok));
        }
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}
