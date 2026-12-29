/** Exercise the installed Desktop product, not an unpacked build or dev harness. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { connectWsClient } from "../../../sdk/typescript/packages/client-sdk/ws.mjs";
import { classifyAdmissionAlert, observeDesktopAdmission } from "./desktop-admission-evidence.mjs";
import { checkEmbeddedKernel } from "./check-embedded-kernel.mjs";

const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
export async function smokeInstalledCoding({ executable, unpackaged, root, platformLabel, processProbe, cleanupProvider, isolateUnixHome = false }) {
  assert.notEqual(Boolean(executable), Boolean(unpackaged), "Use exactly one Desktop launch mode");
  if (unpackaged) {
    assert.equal(typeof unpackaged.main, "string");
    assert.equal(typeof unpackaged.kernel, "string");
    assert.ok(["admission", "full-session"].includes(unpackaged.mode ?? "admission"));
  }
  const data = join(root, "data");
  const workspace = join(root, "workspace");
  const calls = [];
  const modelId = "release-test";
  const prompt = "Reply with the Desktop release smoke marker.";
  const marker = "DUYA_INSTALLED_DESKTOP_CODING_OK";
  const restartPrompt = "Reply with the post-restart Desktop release smoke marker.";
  const restartMarker = "DUYA_INSTALLED_DESKTOP_RECOVERY_OK";
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(DUYA_|OPENAI_|ANTHROPIC_)/i.test(key)));
  Object.assign(env, { DUYA_DATA_ROOT: data, DUYA_MODEL_NAME: modelId, DUYA_MODEL_PROTOCOL: "openai",
    DUYA_MODEL_API_KEY: "fixture-only", NO_PROXY: "127.0.0.1,localhost" });
  if (unpackaged) env.DUYA_KERNEL_BIN = unpackaged.kernel;
  const model = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: modelId, object: "model" }] }));
        return;
      }
      const body = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 2_000_000) { res.writeHead(413).end(); return; }
        body.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(body).toString("utf8"));
      const turn = [prompt, restartPrompt].findIndex(text => JSON.stringify(input.messages?.at(-1))?.includes(text));
      const matching = req.method === "POST" && req.url === "/v1/chat/completions" &&
        input.model === modelId && turn >= 0;
      calls.push({ method: req.method, route: req.url, model: input.model, matching, turn });
      if (!matching) { res.writeHead(400).end(); return; }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const [delta, finish_reason] of [[{ role: "assistant", content: turn === 0 ? marker : restartMarker }, null], [{}, "stop"]]) {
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
  const admissionProbes = new WeakMap();
  const attachProbe = page => {
    if (!admissionProbes.has(page)) admissionProbes.set(page, observeDesktopAdmission(page));
  };
  async function launch() {
    app = await _electron.launch({
      ...(unpackaged ? {} : { executablePath: executable }),
      args: [...(unpackaged ? [unpackaged.main] : []), `--user-data-dir=${join(root, "profile")}`, "--lang=en-US"],
      env, timeout: 30_000,
    });
    ownerPid = app.process().pid;
    app.on("window", attachProbe);
    const page = await app.firstWindow();
    attachProbe(page);
    await expect(page.locator("[data-duya-shell]")).toHaveAttribute("data-active-plugin", "builtin:duya-coding",
      { timeout: 30_000 });
    const endpoint = await page.evaluate(() => window.duyaHost.kernel.getEndpoint());
    await checkEmbeddedKernel(endpoint, manifest.duya.kernelVersion);
    client = await connectWsClient(endpoint.wsUrl, { token: endpoint.token });
    return page;
  }
  const expectedCall = turn => ({ method: "POST", route: "/v1/chat/completions", model: modelId, matching: true, turn });
  const expectedCalls = [expectedCall(0)];
  let stage = "setup";
  const begin = name => { stage = name; console.log(`START: ${platformLabel} Desktop ${name}`); };
  const pass = () => console.log(`PASS: ${platformLabel} Desktop ${stage}`);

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
    // Environment creates the Kernel's default route; the product model
    // catalog is independently backed by ready account records + discovery.
    const accountId = "installed-desktop-fixture";
    await writeFile(join(data, "accounts.json"), JSON.stringify({
      [accountId]: {
        meta: { accountId, providerId: "openai-compatible", authType: "api_key", label: "Installed Desktop fixture",
          status: "ready", endpointOrigin: new URL(env.DUYA_MODEL_BASE_URL).origin, endpointBaseUrl: env.DUYA_MODEL_BASE_URL },
        credential: { type: "api_key", key: "fixture-only" },
      },
    }), { flag: "wx", mode: 0o600 });
    begin("installed-launch");
    const page = await launch();
    pass();
    begin("workspace-tool-trust-policy");
    let rendererErrors = 0;
    page.on("pageerror", () => { rendererErrors++; });
    // The native picker returns the disposable folder. No host or model path is mocked.
    await app.evaluate(({ dialog }, dir) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] }); }, workspace);
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await page.getByRole("button", { name: "Workspace", exact: true }).click();
    await page.getByRole("menuitem", { name: /Open folder/ }).click();
    await expect(page.getByRole("button", { name: "Workspace", exact: true })).toHaveText("workspace");
    // The real Host status is CodeGraph-specific. A clean profile without
    // that tool returns unavailable and has nothing to authorize; never
    // infer authorization from a missing dialog or a rejected IPC request.
    const trust = page.getByRole("dialog", { name: "Trust this folder?" });
    const status = async () => {
      const value = await page.evaluate(
        path => window.duyaHost.pluginService("builtin:duya-coding", "workspace-trust-status", path),
        workspace,
      ).catch(() => "bridge-error");
      return ["ask", "trusted", "restricted", "unavailable", "bridge-error"].includes(value) ? value : "unknown";
    };
    const before = await status();
    console.log(`Installed workspace tool status: ${before}`);
    if (before === "ask") {
      await expect(trust).toBeVisible();
      await trust.getByRole("button", { name: "Trust this folder", exact: true }).click();
      await expect.poll(status).toBe("trusted");
      await expect(trust).toBeHidden();
    } else if (before === "unavailable") {
      await expect(trust).toBeHidden();
    } else {
      assert.equal(before, "trusted", "Unexpected Host-reported workspace-tool trust state");
    }
    pass();
    const send = async (text, targetPage = page) => {
      await targetPage.getByRole("textbox", { name: "Message input" }).fill(text);
      await targetPage.getByRole("button", { name: "Send", exact: true }).click();
    };
    let actorId;
    const findCoding = async () => {
      const rows = (await client.actors.list({ limit: 100 })).actors;
      const coding = rows.filter(row => row.metadata?.protocol === "duya.coding/v1");
      assert.ok(coding.length <= 1, "Fresh smoke workspace should have at most one Coding actor");
      return coding[0]?.id ?? coding[0]?.actor_id;
    };
    const hasTurn = async (id, text) => (await client.actors.entries({ actor_id: id, after_seq: 0, limit: 100 }))
      .entries.some(row => row.kind === "conversation.assistant_turn" && JSON.stringify(row.data).includes(text));
    try {
      begin("first-model-chosen-in-catalog");
      const selectable = await page.evaluate(async ({ account, model }) => {
        const result = await window.duyaHost.modelCatalog.list(true);
        return result.catalog.some(row => row.providerId === "openai-compatible" &&
          row.accountId === account && row.modelId === model && row.enabled !== false);
      }, { account: accountId, model: modelId });
      assert.equal(selectable, true, "The real catalog did not discover the isolated fixture model");
      // Keep independent title generation from looking like a replay of the
      // Coding turn when counting model requests.
      await page.evaluate(() => window.duyaHost.pluginService("builtin:duya-coding", "coding-title-settings-save", "off"));
      const picker = page.getByRole("button", { name: "Model", exact: true });
      await picker.click();
      await page.getByRole("menuitemcheckbox", { name: modelId, exact: true }).click();
      await expect(picker).toHaveText(modelId);
      pass();
      begin("actor-created");
      await send(prompt);
      await expect.poll(async () => !!(actorId = await findCoding()), { timeout: 15_000 }).toBe(true);
      const routeId = "catalog-" + createHash("sha256").update(
        JSON.stringify(["openai-compatible", accountId, modelId, env.DUYA_MODEL_BASE_URL]),
      ).digest("hex");
      const { actor } = await client.actors.get(actorId);
      assert.equal(actor.metadata?.modelProfile === routeId, true, "Actor was not admitted with the selected model profile");
      const { resources } = await client.resources.list("/models/");
      assert.equal(resources.some(row => row.resource === `/models/${routeId}` && row.action === "complete"),
        true, "Selected model was not activated in the Kernel");
      pass();
      if (unpackaged && unpackaged.mode !== "full-session") {
        console.log("PASS: native unpackaged admission (catalog, model selection, active route, actor). Reply and recovery not evaluated.");
        return;
      }
      begin("first-request-observed");
      await expect.poll(() => calls.length, { timeout: 30_000 }).toBeGreaterThan(0);
      assert.deepEqual(calls, expectedCalls);
      pass();
      begin("first-reply-rendered-and-recorded");
      await expect(page.getByText(marker, { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => hasTurn(actorId, marker), { timeout: 15_000 }).toBe(true);
      assert.deepEqual(calls, expectedCalls);
      pass();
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
      const alerts = await page.getByRole("alert").filter({ visible: true }).allTextContents().catch(() => null);
      const visibleAlertCount = alerts?.length ?? -1;
      const alertCategories = (alerts ?? []).slice(0, 10).map(classifyAdmissionAlert);
      // Empty outcomes only mean no spawn frame was observed, not definitive proof
      // the socket was attached early enough to see every request.
      const observedSpawnOutcomes = admissionProbes.get(page)?.() ?? [];
      const trustPromptVisible = await trust.isVisible().catch(() => null);
      console.error("Desktop Coding evidence:", JSON.stringify({ ...diagnostics, rendererErrors,
        visibleAlertCount, alertCategories, observedSpawnOutcomes, trustPromptVisible,
        fixtureRequests: calls.length, matchedFixtureRequests: calls.filter(row => row.matching).length }));
      throw error;
    }

    begin("force-kill-and-reopen");
    const original = await processId();
    assert.ok(original, "Could not identify the app's installed Kernel");
    assert.equal(await processId(true), original);
    client.close();
    client = undefined;
    await app.close();
    app = undefined;
    assert.equal(await processId(), null, "Original Desktop instance did not release its Kernel");

    const reopened = await launch();
    const restarted = await processId();
    assert.ok(restarted && restarted !== original, "Desktop did not start a replacement Kernel");
    assert.ok(await hasTurn(actorId, marker), "Recorded response unavailable to Desktop after force-kill restart");
    assert.deepEqual(calls, expectedCalls, "Restoring completed history replayed the model request");
    await expect(reopened.getByText(marker, { exact: true })).toBeVisible({ timeout: 15_000 });
    assert.deepEqual(calls, expectedCalls, "Loading completed history replayed the model request");
    pass();
    begin("second-request-after-restart");
    await send(restartPrompt, reopened);
    await expect.poll(() => calls.length, { timeout: 30_000 }).toBeGreaterThan(1);
    assert.deepEqual(calls, [...expectedCalls, expectedCall(1)]);
    pass();
    begin("second-reply-on-same-actor");
    await expect(reopened.getByText(restartMarker, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => hasTurn(actorId, restartMarker), { timeout: 15_000 }).toBe(true);
    assert.equal(await findCoding(), actorId);
    assert.deepEqual(calls, [...expectedCalls, expectedCall(1)]);
    pass();
  } catch (error) {
    console.error(`FAIL: ${platformLabel} Desktop ${stage}`);
    throw error;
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
