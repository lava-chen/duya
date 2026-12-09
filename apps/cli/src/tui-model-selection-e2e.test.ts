import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { ensureLocalHost, formatModelProfileLabel, HostModelRegistryService, resolveKerneldBinary } from "@duya/client/host";
import { getSessionModelProfile, isSessionRunning } from "@duya/agent-coding/presentation";
import { resolveCliDistribution } from "./distribution.js";
import { activateTui } from "./tui/runtime/activation.js";
import { loadTuiPluginsFromDisk } from "./tui/runtime/plugin-loader.js";
import { TuiController } from "./tui/shells/session/controller.js";

describe.skipIf(!fs.existsSync(resolveKerneldBinary()))("TUI model selection through Kernel", () => {
  it("loads saved profiles and routes completed turns to the selected endpoint per session", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-tui-model-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "duya-tui-model-workspace-"));
    const calls: { url?: string; model: string }[] = [];
    let healthChecks = 0;
    const server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/strata/v1/models") {
        healthChecks += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen4-35b-a3b-compact", context_length: 32768 }] }));
        return;
      }
      if (req.method !== "POST" || !["/primary/v1/chat/completions", "/strata/v1/chat/completions"].includes(req.url ?? "")) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
      calls.push({ url: req.url, model: body.model });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end([
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 1 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""));
    });
    let host: Awaited<ReturnType<typeof ensureLocalHost>> | undefined;
    let controller: TuiController | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Fixture server has no TCP address");
      const origin = `http://127.0.0.1:${addr.port}`;
      const profiles = [
        { id: "default", upstreamModel: "gpt-4o", protocol: "openai", baseUrl: origin + "/primary/v1", apiKey: "mock" },
        { id: "strata-qwen4", providerId: "openai-compatible", modelId: "qwen4-35b-a3b-compact",
          accountId: "strata-local", baseUrlOverride: origin + "/strata/v1", contextWindow: 32768 },
      ];
      fs.writeFileSync(path.join(dataDir, "model-services.toml"), [
        "[providers.strata]", 'type = "strata"', 'mode = "external"', 'profiles = ["strata-qwen4"]',
        `endpoint = "${origin}/strata/v1"`, 'health_path = "/strata/v1/models"', 'on_exit = "stop"',
        "startup_timeout_ms = 4000", "load_timeout_ms = 4000", "max_concurrency = 1",
      ].join("\n"), { mode: 0o600 });
      const saved = JSON.stringify({ profiles });
      fs.writeFileSync(path.join(dataDir, "models.json"), saved);
      fs.writeFileSync(path.join(dataDir, "accounts.json"), JSON.stringify({
        "strata-local": { meta: { accountId: "strata-local", providerId: "openai-compatible",
          authType: "api_key", label: "Strata", status: "ready", endpointOrigin: origin },
          credential: { type: "api_key", key: "mock-local" } },
      }), { mode: 0o600 });

      const registry = new HostModelRegistryService({ dataDir, providers: [{
        id: "openai", family: "openai-chat", baseUrl: origin + "/primary/v1",
      }, { id: "openai-compatible", family: "openai-chat", baseUrl: origin + "/strata/v1" }] });
      await registry.loginApiKey({ providerId: "openai", apiKey: "mock-catalog-key", fetchImpl: async () => Response.json({ data: [] }) });
      const dist = await resolveCliDistribution();
      host = await ensureLocalHost({ dataDir, ephemeral: true, harnesses: dist.harnesses,
        defaultHarnessName: dist.defaultHarnessName, runtime: registry.runtime });
      const readModelServiceStatus = () => host!.client.call("models.services.status", {});
      const loaded = await loadTuiPluginsFromDisk({ bundledPluginDirs: dist.bundledPluginDirs });
      const { registry: extensions } = activateTui({
        plan: loaded.plan, extraExtensions: loaded.extensions, capabilities: { images: null, hyperlinks: false },
      });
      const options = {
        resolveComposerInput: (protocol: string | null) => extensions.resolveComposerInput(protocol),
        resolveSessionCapability: (protocol: string | null, id: string) => extensions.resolveSessionCapability(protocol, id),
        readModelServiceStatus,
        sessions: host.sessions.withPresentation(dist.agentClients.get(dist.defaultProtocol!)!.presentation), cwd,
        harnessName: host.defaultHarnessName!, defaultProtocol: dist.defaultProtocol,
        defaultTraits: dist.defaultTraits, grants: dist.grants,
        registry, mountModelProfile: host.mountModelProfile,
        profiles: host.profiles.map(p => ({ id: p.id, ...formatModelProfileLabel(p) })),
      };
      controller = new TuiController(options);
      await controller.init();
      const actorId = controller.getActiveSession()!.actorId;
      await controller.handleInputLine("/model");
      expect(controller.getModels().find(x => x.profileId === "strata-qwen4"))
        .toMatchObject({ modelId: "qwen4-35b-a3b-compact", capabilities: { contextWindow: 32768 } });
      const renderText = () => stripVTControlCharacters(controller!.render(150, 24));
      await expect.poll(renderText).toContain("strata-qwen4 (local: standby)");
      expect(renderText()).not.toMatch(/default[^\n]*local:/u);
      expect(healthChecks).toBe(0); // Reading state must not probe or load the backend.
      await controller.handleKey({ name: "down" });
      await controller.handleKey({ name: "return" });
      expect(controller.getUiState().notice).toContain("Model: strata-qwen4");
      expect(getSessionModelProfile(controller.getActiveProjection())).toBe("strata-qwen4");
      expect(calls).toHaveLength(0); // Switching must not run a prompt or call a model.
      expect(controller.getActiveProjection().entries.some(e => e.kind === "conversation.user_msg")).toBe(false);

      await controller.dispose();
      controller = new TuiController(options);
      await controller.init(actorId);
      expect(controller.getUiState().activeModel).toBe("openai-compatible:qwen4-35b-a3b-compact");
      await controller.handleInputLine("reply with OK");
      await expect.poll(() => !isSessionRunning(controller!.getActiveProjection()) && (
        controller!.getActiveProjection().entries.some(e => e.kind === "conversation.assistant_turn")
      ), { timeout: 7000 }).toBe(true);
      expect(calls).toEqual([{ url: "/strata/v1/chat/completions", model: "qwen4-35b-a3b-compact" }]);

      expect(healthChecks).toBeGreaterThan(0);
      await controller.handleInputLine("/model");
      await expect.poll(renderText).toContain("strata-qwen4 (local: ready)");
      await controller.handleKey({ name: "escape" });

      const secondActorId = await controller.createAndSwitchSession();
      expect(secondActorId).not.toBe(actorId);
      expect(controller.getUiState().activeModel).toBe("openai:gpt-4o");
      await controller.switchSession(actorId);
      expect(controller.getUiState().activeModel).toBe("openai-compatible:qwen4-35b-a3b-compact");

      const configPath = path.join(dataDir, "models.json");
      fs.writeFileSync(configPath, JSON.stringify({ profiles: [...profiles, { ...profiles[1]!, id: "not-mounted" }] }));
      await controller.handleInputLine("/model not-mounted");
      expect(controller.getUiState().notice).toContain("is not mounted or allowed");
      expect(getSessionModelProfile(controller.getActiveProjection())).toBe("strata-qwen4");
      expect(calls).toHaveLength(1);
      fs.writeFileSync(configPath, saved);

      await controller.handleInputLine("/model default");
      expect(controller.getUiState().notice).toContain("Model: default");
      await controller.handleInputLine("again");
      await expect.poll(() => calls.length, { timeout: 7000 }).toBe(2);
      expect(calls[1]).toEqual({ url: "/primary/v1/chat/completions", model: "gpt-4o" });
      expect(fs.readFileSync(path.join(dataDir, "models.json"), "utf8")).toBe(saved);
      await controller.handleInputLine("/model gpt-4o-min");
      expect(controller.getModels()[controller.getUiState().selectedModelIdx])
        .toMatchObject({ providerId: "openai", modelId: "gpt-4o-mini" });
      await controller.handleKey({ name: "return" });
      expect(controller.getUiState().notice).toBe("Model: openai:gpt-4o-mini");
      const catalogId = getSessionModelProfile(controller.getActiveProjection())!;
      expect(catalogId).toMatch(/^catalog-/);
      await controller.handleInputLine("/model openai:gpt-4o-mini");
      expect(registry.listRegisteredProfiles().filter(p => p.id === catalogId)).toHaveLength(1);
      await controller.handleInputLine("use the catalog model");
      await expect.poll(() => calls.length, { timeout: 7000 }).toBe(3);
      expect(calls[2]).toEqual({ url: "/primary/v1/chat/completions", model: "gpt-4o-mini" });
      await controller.switchSession(secondActorId);
      expect(controller.getUiState().activeModel).toBe("openai:gpt-4o");

    } finally {
      await controller?.dispose();
      await host?.dispose();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
