import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MODEL_CONTEXT_SCHEMA_KEY, readModelContextLimits, resolvePromptCacheTtlMs } from "@duya/ai/catalog";
import { startModelProviderServer } from "@duya/ai/provider";
import { FileAccountStore } from "./account-store.js";
import {
  loadModelProfiles,
  resolvePersistedModelProfile,
  saveRegisteredProfiles,
} from "./config.js";
import {
  createHostModelRuntime,
  ensureModelProviders,
  mountPersistedModelProfile,
} from "./providers.js";
import type { KernelClient } from "@duya-ai/client-sdk";

function encodeFakeJwt(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

function invokeModelOverUds(
  socketPath: string,
  resource: string,
  text: string,
): Promise<{ ok: boolean; result?: unknown; error?: unknown }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buffer = "";
    sock.on("connect", () => {
      sock.write(
        `${JSON.stringify({
          frame: "call",
          id: "c_1",
          op: "provider.invoke",
          payload: {
            resource,
            action: "complete",
            args: { messages: [{ role: "user", content: [{ type: "text", text }] }] },
            stream: false,
          },
        })}\n`,
      );
    });
    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl).trim();
      if (!line) return;
      const parsed = JSON.parse(line) as { frame: string; ok?: boolean; result?: unknown; error?: unknown };
      if (parsed.frame === "reply") {
        sock.end();
        resolve({ ok: Boolean(parsed.ok), result: parsed.result, error: parsed.error });
      }
    });
    sock.on("error", reject);
  });
}

describe("Host account-backed model profiles & provider runtime wiring", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn().catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("synthesizes default ModelProfile from accounts.json and preserves ModelProfile entries in models.json", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-host-cfg-"));
    tempDirs.push(dir);

    const prevKeys = {
      DUYA_MODEL_API_KEY: process.env.DUYA_MODEL_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      DUYA_MODEL_NAME: process.env.DUYA_MODEL_NAME,
      DUYA_MODEL_BASE_URL: process.env.DUYA_MODEL_BASE_URL,
      DUYA_MODEL_PROTOCOL: process.env.DUYA_MODEL_PROTOCOL,
    };
    delete process.env.DUYA_MODEL_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.DUYA_MODEL_NAME;
    delete process.env.DUYA_MODEL_BASE_URL;
    delete process.env.DUYA_MODEL_PROTOCOL;

    try {
      const store = new FileAccountStore(dir);
      await store.modify("codex_acc", async () => ({
        meta: {
          accountId: "codex_acc",
          providerId: "openai-codex",
          authType: "oauth",
          label: "Codex",
          status: "ready",
        },
        credential: {
          type: "oauth",
          accessToken: encodeFakeJwt("acct_123"),
          refreshToken: "refresh_1",
          expiresAt: Date.now() + 3_600_000,
        },
      }));

      const fromAccounts = loadModelProfiles(dir);
      expect(fromAccounts).toEqual([
        {
          id: "default",
          providerId: "openai-codex",
          modelId: "gpt-6.2-sol",
          accountId: "codex_acc",
        },
      ]);

      saveRegisteredProfiles(dir, [
        {
          id: "openai-codex:gpt-6.2-astra",
          providerId: "openai-codex",
          modelId: "gpt-6.2-astra",
          accountId: "codex_acc",
        },
      ]);
      const fromModelsJson = loadModelProfiles(dir);
      expect(fromModelsJson[0]).toEqual({
        id: "default",
        providerId: "openai-codex",
        modelId: "gpt-6.2-astra",
        accountId: "codex_acc",
      });
      expect(fromModelsJson[1]).toEqual({
        id: "openai-codex:gpt-6.2-astra",
        providerId: "openai-codex",
        modelId: "gpt-6.2-astra",
        accountId: "codex_acc",
      });
    } finally {
      for (const [k, v] of Object.entries(prevKeys)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("routes /models/default through FileAccountStore OAuth credentials on the UDS provider server", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-host-prov-"));
    tempDirs.push(dir);
    const jwt = encodeFakeJwt("chatgpt_acc_77");

    const store = new FileAccountStore(dir);
    await store.modify("openai-codex", async () => ({
      meta: {
        accountId: "openai-codex",
        providerId: "openai-codex",
        authType: "oauth",
        label: "OpenAI Codex",
        status: "ready",
      },
      credential: {
        type: "oauth",
        accessToken: jwt,
        refreshToken: "rt_1",
        expiresAt: Date.now() + 3_600_000,
      },
    }));

    let seenUrl = "";
    let seenHeaders: Headers | undefined;
    const socketPath = path.join(dir, "model-provider.sock");
    const server = await startModelProviderServer({
      socketPath,
      prefix: "/models/",
      profiles: loadModelProfiles(dir),
      runtime: createHostModelRuntime(dir),
      resolveProfile: (id) => resolvePersistedModelProfile(dir, id),
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenHeaders = new Headers(init?.headers);
        return new Response(
          [
            `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } })}\n\n`,
            `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: "Hello from Codex" })}\n\n`,
            `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", content: [{ type: "output_text", text: "Hello from Codex" }] } })}\n\n`,
            `data: ${JSON.stringify({
              type: "response.completed",
              response: { status: "completed", usage: { input_tokens: 100, output_tokens: 20 } },
            })}\n\n`,
          ].join(""),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    cleanups.push(() => server.close());

    const reply = await invokeModelOverUds(socketPath, "/models/default", "hey");
    expect(reply.ok).toBe(true);
    expect(seenUrl).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(seenHeaders?.get("authorization")).toBe(`Bearer ${jwt}`);
    expect(seenHeaders?.get("originator")).toBe("duya");
    expect(seenHeaders?.get("chatgpt-account-id")).toBe("chatgpt_acc_77");
  });

  it("unregisters and replaces stale mounted /models/ provider when descriptor descriptions mismatch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-host-stale-"));
    tempDirs.push(dir);
    let currentResources: Array<{ resource: string; description: string; args_schema?: unknown }> = [
      { resource: "/models/default", description: "openai model completion (gpt-4o)" },
    ];
    const events: string[] = [];

    const mockClient = {
      resources: {
        async list() {
          return { resources: currentResources };
        },
        async unregisterProvider(prefix: string) {
          events.push(`unregister:${prefix}`);
          currentResources = [];
        },
        async registerProvider(input: { prefix: string; descriptors: typeof currentResources }) {
          events.push(`register:${input.prefix}`);
          currentResources = input.descriptors.map((d) => ({
            resource: d.resource,
            description: d.description,
            args_schema: d.args_schema,
          }));
        },
      },
    } as unknown as KernelClient;

    const handle = await ensureModelProviders({
      client: mockClient,
      dataDir: dir,
      ephemeral: true,
      profiles: [
        {
          id: "default",
          providerId: "openai-codex",
          modelId: "gpt-6.2-sol",
          accountId: "openai-codex",
        },
      ],
    });
    cleanups.push(() => handle.stop());

    expect(events).toEqual(["unregister:/models/", "register:/models/"]);
    expect(currentResources[0]?.description).toBe("openai-codex model completion (gpt-6.2-sol)");

    expect(readModelContextLimits(currentResources[0]?.args_schema)).toMatchObject({
      contextWindow: 500_000,
      maxOutputTokens: 128_000,
    });
    expect(JSON.stringify(currentResources[0]?.args_schema)).not.toContain("accountId");

    // Second check with matching descriptors reuses existing registration without unregistering
    const reused = await ensureModelProviders({
      client: mockClient,
      dataDir: dir,
      ephemeral: true,
      profiles: [
        {
          id: "default",
          providerId: "openai-codex",
          modelId: "gpt-6.2-sol",
          accountId: "openai-codex",
        },
      ],
    });
    expect(reused.socketPath).toBeNull();
    expect(events).toEqual(["unregister:/models/", "register:/models/"]);

    // Retained registrations cannot stand in for a listening provider.
    const retained = currentResources;
    await handle.stop();
    currentResources = retained;
    events.length = 0;
    const recovered = await ensureModelProviders({
      client: mockClient, dataDir: dir, ephemeral: true,
      profiles: [{ id: "default", providerId: "openai-codex", modelId: "gpt-6.2-sol", accountId: "openai-codex" }],
    });
    cleanups.push(() => recovered.stop());
    expect(recovered.socketPath).not.toBeNull();
    expect(events).toEqual(["unregister:/models/", "register:/models/"]);
  });

  it.skipIf(process.platform === "win32")("starts the exact packaged worker before registering the selected persisted route", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-worker-"));
    tempDirs.push(dir);
    saveRegisteredProfiles(dir, [{ id: "selected", protocol: "openai", providerId: "openai", upstreamModel: "gpt-4o" }]);
    const entrypoint = path.join(dir, "provider-worker.cjs");
    const pidPath = path.join(dir, "fixture.pid");
    fs.writeFileSync(entrypoint, `
      const { writeFileSync } = require("node:fs");
      const { createServer } = require("node:net");
      const { dataDir, socketPath, preserveExistingSocket } = JSON.parse(process.env.DUYA_PROVIDER_CONFIG_JSON);
      if (!preserveExistingSocket || process.env.ELECTRON_RUN_AS_NODE !== "1") process.exit(3);
      writeFileSync(require("node:path").join(dataDir, "fixture.pid"), String(process.pid));
      const server = createServer(socket => socket.end());
      server.listen(socketPath);
      process.on("SIGTERM", () => server.close(() => process.exit(0)));
    `);
    cleanups.push(async () => {
      if (fs.existsSync(pidPath)) process.kill(Number(fs.readFileSync(pidPath, "utf8")), "SIGTERM");
    });
    const registered: unknown[] = [];
    const client = { resources: { async registerProvider(value: unknown) { registered.push(value); } } } as unknown as KernelClient;
    const worker = { program: process.execPath, entrypoint };
    const alias = path.join(dir, "alias.cjs");
    fs.symlinkSync(entrypoint, alias);
    await expect(mountPersistedModelProfile(client, dir, "selected", undefined, { ...worker, entrypoint: alias }))
      .rejects.toThrow("not a regular file");
    await expect(mountPersistedModelProfile(client, dir, "selected", undefined, { ...worker, program: path.join(dir, "absent") }))
      .rejects.toThrow("Could not start");
    expect(registered).toEqual([]);
    await Promise.all([
      mountPersistedModelProfile(client, dir, "selected", undefined, worker),
      mountPersistedModelProfile(client, dir, "selected", undefined, worker),
    ]);
    expect(registered).toHaveLength(2);
    expect(registered[0]).toMatchObject({
      prefix: "/models/",
      endpoint: { type: "unix_socket", path: path.join(dir, "model-provider.sock") },
      descriptors: [{ resource: "/models/selected" }],
    });
  });

  it("advertises the provider prompt-cache TTL on mounted DeepSeek descriptors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-host-deepseek-ttl-"));
    tempDirs.push(dir);
    let currentResources: Array<{ resource: string; description: string; args_schema?: unknown }> = [];
    const mockClient = {
      resources: {
        async list() {
          return { resources: currentResources };
        },
        async unregisterProvider(_prefix: string) {
          currentResources = [];
        },
        async registerProvider(input: { prefix: string; descriptors: typeof currentResources }) {
          currentResources = input.descriptors.map((d) => ({
            resource: d.resource,
            description: d.description,
            args_schema: d.args_schema,
          }));
        },
      },
    } as unknown as KernelClient;

    const handle = await ensureModelProviders({
      client: mockClient,
      dataDir: dir,
      ephemeral: true,
      profiles: [
        { id: "deepseek", providerId: "deepseek", protocol: "openai", upstreamModel: "deepseek-chat" },
      ],
    });
    cleanups.push(() => handle.stop());

    expect(currentResources).toHaveLength(1);
    expect(readModelContextLimits(currentResources[0]?.args_schema)).toMatchObject({
      cacheTtlMs: 6 * 60 * 60 * 1000,
    });
  });

  it("overlaps descriptor resolution and resources.list on warm reuse without duplicate list RPCs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-host-overlap-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "model-provider.sock");
    const server = net.createServer((sock) => sock.end());
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const events: string[] = [];
    let releaseResolve!: () => void;
    let releaseList!: () => void;
    const resolveGate = new Promise<void>((r) => { releaseResolve = r; });
    const listGate = new Promise<void>((r) => { releaseList = r; });
    let listCalls = 0;
    let unregisterCalls = 0;
    let registerCalls = 0;

    const fakeRuntime = {
      async resolveModelSpec() {
        events.push("start:resolve");
        await resolveGate;
        events.push("end:resolve");
        return {
          capabilities: { contextWindow: 128_000, maxOutputTokens: 16_000 },
        };
      },
    } as unknown as ReturnType<typeof createHostModelRuntime>;

    const expectedCacheTtlMs = resolvePromptCacheTtlMs("openai", undefined);
    const mockClient = {
      resources: {
        async list() {
          listCalls++;
          events.push("start:list");
          await listGate;
          events.push("end:list");
          return {
            resources: [
              {
                resource: "/models/default",
                description: "openai model completion (gpt-4o)",
                args_schema: {
                  type: "object",
                  [MODEL_CONTEXT_SCHEMA_KEY]: {
                    contextWindow: 128_000,
                    maxOutputTokens: 16_000,
                    ...(expectedCacheTtlMs !== undefined ? { cacheTtlMs: expectedCacheTtlMs } : {}),
                  },
                },
              },
            ],
          };
        },
        async unregisterProvider() {
          unregisterCalls++;
        },
        async registerProvider() {
          registerCalls++;
        },
      },
    } as unknown as KernelClient;

    const ensurePromise = ensureModelProviders({
      client: mockClient,
      dataDir: dir,
      ephemeral: true,
      runtime: fakeRuntime,
      profiles: [{ id: "default", providerId: "openai", protocol: "openai", upstreamModel: "gpt-4o" }],
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(["start:resolve", "start:list"]);
    releaseList();
    releaseResolve();

    const handle = await ensurePromise;
    cleanups.push(() => handle.stop());
    expect(handle.socketPath).toBeNull();
    expect(listCalls).toBe(1);
    expect(unregisterCalls).toBe(0);
    expect(registerCalls).toBe(0);
  });
});
