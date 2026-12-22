import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connectClient, type KernelClient } from "@duya-ai/client-sdk";
import { expect, it, vi } from "vitest";
import { createRemoteMcpConnections } from "./mcp-connections.js";

it.each(["legacy", "modern", "repository"])("checks %s accounts with a real read, isolates calls, restores and disconnects", async (protocol) => {
  const root = await mkdtemp(join(tmpdir(), "duya-remote-mcp-"));
  const mounted = new Set<string>();
  const binary = process.env.DUYA_TEST_MCP_KERNEL;
  const socket = join(root, "kernel.sock");
  function startDaemon() {
    return binary ? spawn(binary, ["serve", "--data-dir", root, "--socket", socket], { stdio: "ignore" }) : undefined;
  }
  let daemon = startDaemon();
  async function stopDaemon() {
    if (!daemon || daemon.exitCode !== null) return;
    const done = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await done;
  }
  const fallback = {
    close() {},
    resources: {
      async registerProvider(input: { prefix: string }) { mounted.add(input.prefix); },
      async unregisterProvider(prefix: string) { mounted.delete(prefix); },
    },
  } as unknown as KernelClient;
  const factory = () => daemon ? connectClient(socket) : Promise.resolve(fallback);
  let observation: KernelClient | undefined;
  const service = "https://mcp.example.com/api";
  const issuer = "https://auth.example.com/team/oauth";
  let challenge = "";
  let signedIn = 0;
  let refreshes = 0;
  let loseRefreshResponse = false;
  let currentOAuth = "";
  let rejectNextOAuthRead = false;
  let checks = 0;
  const accepted = new Set<string>(["fixture-pat", "fixture-pat-rotated", "list-only"]);
  const expired = new Set<string>();
  const seenRequests: string[] = [];
  const key = randomBytes(32);
  let enableWrites = false;
  const dynamic = protocol !== "legacy";
  const expanded = protocol === "repository";
  const modern = dynamic;
  const fixtureWrites = ["issue_write", "push_files", "actions_run_trigger"];
  let newCatalog = false;
  let permitSensitive = false;
  let revokeDuringApproval = false;
  let providerAllowsWrites = true;
  let checkoutHost: ReturnType<typeof createRemoteMcpConnections> | undefined;
  let checkoutAccount: string | undefined;
  const reviewSensitive = vi.fn(async (_provider: string, _account: string, _review: import("./mcp-connections.js").RemoteMcpToolReview) => {
    if (revokeDuringApproval) await checkoutHost!.setWriteMode!(checkoutAccount!, "read-only");
    return permitSensitive;
  });
  const writeCalls: string[] = [];
  const options: Parameters<typeof createRemoteMcpConnections>[0] = {
    dataDir: root, client: factory,
    presets: [{ id: "fixture-provider", name: "Fixture provider", rotatingRefreshTokens: true,
      url: service, origins: [new URL(service).origin, new URL(issuer).origin], clientId: "registered",
      clientSecret: "fixture-client-secret", scopes: ["readonly"], headers: { "X-MCP-Readonly": "true" },
      tools: dynamic ? undefined : ["get_me", "read_item"], probe: "get_me",
      write: dynamic ? { version: 3, headers: { "X-MCP-Toolsets": "all" } } : undefined,
    }],
    confirmWriteMode: async () => enableWrites,
    confirmSensitiveWrite: reviewSensitive,
    seal(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    },
    unseal(value) {
      const data = Buffer.from(value, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString();
    },
    authorize(action) {
      return action({
        redirectUri: "http://127.0.0.1:43131/mcp/oauth-callback",
        async authorize(request) {
          const url = new URL(request.authorizationUrl);
          expect(url.origin).toBe("https://auth.example.com");
          expect(url.searchParams.get("code_challenge_method")).toBe("S256");
          expect(url.searchParams.get("scope")).toBe("readonly");
          challenge = url.searchParams.get("code_challenge")!;
          return { code: "fixture-code", state: request.state };
        },
      }, AbortSignal.timeout(6000));
    },
    fetchImpl: async (input, init) => {
      const url = input.toString();
      expect(init?.redirect).toBe("error");
      if (url === service && init?.method === "GET") return new Response(null, { status: 401, headers: {
        "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/api"',
      } });
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/api") {
        return Response.json({ resource: service, authorization_servers: [issuer], scopes_supported: ["readonly", "write"] });
      }
      if (url === "https://auth.example.com/.well-known/oauth-authorization-server/team/oauth") {
        return Response.json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token" });
      }
      if (url === issuer + "/token") {
        const form = new URLSearchParams(String(init?.body));
        if (form.get("grant_type") === "refresh_token") {
          expect(form.get("refresh_token")).toBe("fixture-refresh-" + currentOAuth);
          refreshes++;
          expect(await readFile(join(root, "remote-mcp-connections.json"), "utf8")).toContain('"pendingRefresh":true');
          if (loseRefreshResponse) throw new Error("Simulated lost rotation response");
          await new Promise(resolve => setTimeout(resolve, 70));
          currentOAuth = "fixture-oauth-refreshed-" + refreshes;
          accepted.add(currentOAuth);
          return Response.json({ access_token: currentOAuth, refresh_token: "fixture-refresh-" + currentOAuth, expires_in: 3600 });
        }
        expect(form.get("code")).toBe("fixture-code");
        expect(form.get("client_secret")).toBe("fixture-client-secret");
        expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(challenge);
        const token = currentOAuth = "fixture-oauth-" + ++signedIn;
        accepted.add(token);
        if (rejectNextOAuthRead) expired.add(token + ":read");
        return Response.json({ access_token: token, refresh_token: "fixture-refresh-" + token, expires_in: 3600 });
      }
      if (url === service) {
        const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        if (!accepted.has(token) || expired.has(token)) return new Response(null, { status: 401 });
        const { id, method, params } = JSON.parse(String(init?.body ?? "{}"));
        seenRequests.push(method);
        if (method === "server/discover" && protocol === "legacy") return Response.json({
          jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" },
        });
        const result = method === "server/discover" ? {
          resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "remote-fixture", version: "1" } },
        } : method === "initialize" ? {
          protocolVersion: "2025-03-26", capabilities: {tools: {}}, serverInfo: { name: "remote-fixture", version: "1" },
        } : method === "tools/list" ? {
          resultType: "complete", tools: ["get_me", "read_item", "unapproved", ...(!new Headers(init?.headers).has("x-mcp-readonly")
            ? [...fixtureWrites, ...(newCatalog ? ["new_tool"] : [])] : [])].map(name => ({
            name,
            inputSchema: { type: "object", properties: {
              ...(fixtureWrites.includes(name) ? { owner: { type: "string", "x-mcp-header": "Owner" }, repo: { type: "string", "x-mcp-header": "Repo" } } : {}),
              ...(name === "issue_write" && newCatalog ? { title: { type: "string" } } : {}),
            } },
            // Deliberately claim issue_write is read-only on the writable channel:
            // the Host still asks, regardless of this remote hint.
            annotations: { readOnlyHint: ["get_me", "read_item", "issue_write"].includes(name) },
          })),
        } : method === "tools/call" ? (() => {
          if (params?.name === "get_me") {
            checks++;
            if (token === "list-only" || expired.has(token + ":read")) return { isError: true, content: [{ type: "text", text: "authorization failed" }] };
            return { content: [{ type: "text", text: "authenticated" }] };
          }
          if (fixtureWrites.includes(params?.name) || params?.name === "new_tool") {
            const headers = new Headers(init?.headers);
            expect(headers.get("x-mcp-readonly")).toBeNull();
            expect(headers.get("x-mcp-toolsets")).toBe("all");
            if (fixtureWrites.includes(params.name)) {
              expect(headers.get("mcp-param-owner")).toBe(modern ? params.arguments.owner : null);
              expect(headers.get("mcp-param-repo")).toBe(modern ? params.arguments.repo : null);
            }
            if (!providerAllowsWrites || (params.name !== "new_tool" && params.arguments.repo !== "test")) {
              return { isError: true, content: [{ type: "text", text: "Provider denied repository or grant" }] };
            }
            if (params.name === "push_files") expect(params.arguments.files).toHaveLength(40);
            if (params.name === "actions_run_trigger") expect(params.arguments.inputs).toEqual({ dry_run: true });
            writeCalls.push(params.name);
            return { content: [{ type: "text", text: "write-observed" }] };
          }
          expect(params?.name).toBe("read_item");
          return { content: [{ type: "text", text: token === "fixture-pat-rotated" ? "personal-rotated" : token === "fixture-pat" ? "personal-sample" : "work-sample" }] };
        })() : undefined;
        if (result) return Response.json({ jsonrpc: "2.0", id, result });
        return new Response(null, { status: 204 });
      }
      throw new Error("Unexpected URL: " + url);
    },
  };
  let definitions = options.presets!;
  if (expanded) {
    definitions = definitions.map(preset => ({ ...preset, fingerprint: "a".repeat(64) }));
    options.loadPresets = async () => definitions;
    delete options.presets;
  }
  const harness = join(root, "remote-read.mjs");
  let testReadSeq = 0;
  async function lookupTool(id: string, tool: string) {
    const prefix = "/ext/mcp/" + id + "/tools/" + tool;
    return (await observation!.resources.list("/ext/mcp/")).resources.find(row => row.resource === prefix || row.resource.startsWith(prefix + "/"));
  }
  async function readThroughKernel(id: string, tool = "read_item", authorize = true, args: Record<string, unknown> = {},
    overrides?: { target?: string; grant?: string }) {
    if (!observation) throw new Error("Kernel unavailable");
    const client = observation;
    const resource = overrides?.target ?? (await lookupTool(id, tool))?.resource ?? "/ext/mcp/" + id + "/tools/" + tool;
    const { actor_id } = await client.actors.spawn({
      harness_spec: { type: "template", name: "remote-read-fixture" }, idempotency_key: "remote-read-" + ++testReadSeq,
      grants: authorize ? [{ resource_pattern: overrides?.grant ?? resource, actions: ["call"], policy: "allow", constraints: {}, expires_at_ms: null }] : [],
    });
    await client.channels.send({ actor_id, payload: { resource, args }, idempotency_key: "read", priority: "normal" });
    let data: unknown;
    await vi.waitFor(async () => {
      data = (await client.actors.entries({actor_id})).entries.find(entry => entry.kind === "fixture.result")?.data;
      expect(data, (await client.actors.get(actor_id)).actor.status).toBeDefined();
    }, { timeout: 6500 });
    return JSON.stringify(data);
  }
  async function registerFixture() {
    if (!observation) return;
    await writeFile(harness, `
      import { connectHarness } from ${JSON.stringify(new URL("../../../../sdk/typescript/packages/harness-sdk/index.mjs", import.meta.url).href)};
      const k = await connectHarness();
      const boot = await k.bootstrap();
      const msg = await k.receive({timeoutMs: 5000});
      if (!msg) throw new Error("Missing input");
      let data;
      try {
        const reply = await k.invoke(msg.payload.resource, "call", msg.payload.args, {idempotencyKey: "fetch"});
        data = {output: reply.output};
      } catch (error) { data = {error: error.code ?? String(error)}; }
      const entryId = "fixture-result-" + k.actorId;
      await k.commit({expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, controlState: {},
        ackedSeqs: [msg.seq], appendEntries: [{entry_id: entryId, parent_id: null, kind: "fixture.result", data}],
        headEntryId: entryId, terminal: true});
      await k.close();
    `);
    await observation.harnesses.register("remote-read-fixture", { type: "command", program: process.execPath, args: [harness], cwd: null, env: {} });
  }
  let host = createRemoteMcpConnections(options);
  try {
    if (daemon) {
      await vi.waitFor(async () => { observation = await factory(); }, { timeout: 5000 });
    }
    expect((await host.list()).presets).toEqual([{ id: "fixture-provider", name: "Fixture provider", browserLogin: true, readOnlyToolNames: dynamic ? undefined : ["get_me", "read_item"] }]);
    await expect(host.connect({ preset: "fixture-provider", label: "Wrong", token: "fixture-invalid" })).rejects.toThrow();
    await expect(host.connect({ preset: "fixture-provider", label: "Lists only", token: "list-only" })).rejects.toThrow();
    expect((await host.list()).accounts).toHaveLength(0);
    await host.connect({ preset: "fixture-provider", label: "Work" });
    await host.connect({ preset: "fixture-provider", label: "Personal", token: "fixture-pat" });
    const [work, personal] = (await host.list()).accounts;
    expect([work?.state, personal?.state]).toEqual(["connected", "connected"]);
    expect(work?.id).not.toBe(personal?.id);
    for (const account of [work, personal]) {
      expect(account?.tools?.filter(tool => !tool.write).map(tool => tool.name).sort()).toEqual(["get_me", "read_item"]);
      expect(account).not.toHaveProperty("sealedToken");
    }
    const disk = await readFile(join(root, "remote-mcp-connections.json"), "utf8");
    expect(disk).not.toMatch(/fixture-oauth|fixture-pat|fixture-client-secret/);
    expect(await host.list()).not.toHaveProperty("sealedToken");
    if (observation) {
      expect(await lookupTool(work!.id, "read_item")).toBeDefined();
      if (expanded) {
        const paths = await host.toolResources();
        expect(paths).toContain((await lookupTool(work!.id, "read_item"))!.resource);
        expect(paths).toContain((await lookupTool(personal!.id, "read_item"))!.resource);
        expect(paths.every(path => /^\/ext\/mcp\/duya-connection-[a-f0-9]{24}\/tools\/[^/]+\/[a-f0-9]{64}$/.test(path))).toBe(true);
        expect((await lookupTool(work!.id, "read_item"))?.description).toMatch(/^\[App: Fixture provider\] /);
      }
      expect(await lookupTool(personal!.id, "read_item")).toBeDefined();
      expect((await observation.resources.list("/ext/mcp/")).resources.some(row => row.resource.endsWith("/unapproved"))).toBe(false);
      await registerFixture();
      expect(await readThroughKernel(work!.id)).toContain("work-sample");
      expect(await readThroughKernel(personal!.id)).toContain("personal-sample");
      expect(await readThroughKernel(work!.id, "unapproved")).not.toContain("work-sample");
      expect(await readThroughKernel(work!.id, "read_item", false)).not.toContain("work-sample");
      if (dynamic) {
        const target = { owner: "duya-ai", repo: "test" };
        const issue = { ...target, title: "Fixture issue", method: "create" };
        expect(work?.writeMode).toBe("read-only");
        expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
        await expect(host.setWriteMode!(work!.id, "read-write")).rejects.toThrow("not enabled");
        enableWrites = true;
        await host.setWriteMode!(work!.id, "read-write");
        expect((await host.list()).accounts[0]?.writeMode).toBe("read-write");
        expect(personal?.writeMode).toBeUndefined();
        expect(await readThroughKernel(personal!.id, "issue_write", true, issue)).not.toContain("write-observed");
        expect(await readThroughKernel(work!.id, "issue_write", false, issue)).not.toContain("write-observed");
        expect(reviewSensitive).not.toHaveBeenCalled();
        expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
        expect(reviewSensitive).toHaveBeenCalledTimes(1);
        expect(writeCalls).toEqual([]);
        permitSensitive = true;
        expect(await readThroughKernel(work!.id, "issue_write", true, { ...issue, repo: "off-scope" })).toContain("Provider denied");
        providerAllowsWrites = false;
        expect(await readThroughKernel(work!.id, "issue_write", true, issue)).toContain("Provider denied");
        providerAllowsWrites = true;
        expect(await readThroughKernel(work!.id, "issue_write", true, issue)).toContain("write-observed");
        if (expanded) {
          const old = (await lookupTool(work!.id, "issue_write"))!.resource;
          const stable = (await lookupTool(work!.id, "read_item"))!.resource;
          newCatalog = true;
          expect(await lookupTool(work!.id, "new_tool")).toBeUndefined();
          await host.list("fixture-provider");
          const changed = (await lookupTool(work!.id, "issue_write"))!;
          expect(changed.resource).not.toBe(old);
          expect(changed.args_schema).toMatchObject({ properties: { title: { type: "string" } } });
          expect((await lookupTool(work!.id, "read_item"))!.resource).toBe(stable);
          expect(await readThroughKernel(work!.id, "issue_write", true, issue, { target: old })).not.toContain("write-observed");
          expect(await readThroughKernel(work!.id, "issue_write", true, issue, { grant: old })).not.toContain("write-observed");
          expect(await readThroughKernel(work!.id, "issue_write", true, issue, { target: old.slice(0, old.lastIndexOf("/")) })).not.toContain("write-observed");
          expect(await readThroughKernel(work!.id, "issue_write", true, issue)).toContain("write-observed");
          permitSensitive = false;
          expect(await readThroughKernel(work!.id, "new_tool", true, {}, { grant: "/ext/mcp/*" })).not.toContain("write-observed");
          permitSensitive = true;
          expect(await readThroughKernel(work!.id, "new_tool", true, {})).toContain("write-observed");

          const files = Array.from({ length: 40 }, (_, i) => ({ path: "src/" + i + ".ts", content: "x".repeat(10_000) }));
          expect(await readThroughKernel(work!.id, "push_files", true, { ...target, branch: "main", files })).toContain("write-observed");
          expect(reviewSensitive.mock.calls.at(-1)?.[2].detail).toContain("Preview truncated");
          expect(await readThroughKernel(work!.id, "actions_run_trigger", true,
            { ...target, method: "run_workflow", workflow_id: "test.yml", ref: "main", inputs: { dry_run: true } })).toContain("write-observed");
          expect(reviewSensitive.mock.calls.at(-1)?.[2].detail).toContain('"dry_run": true');
          checkoutHost = host;
          checkoutAccount = work!.id;
          revokeDuringApproval = true;
          expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
          revokeDuringApproval = false;
          expect(writeCalls).toEqual(["issue_write", "issue_write", "new_tool", "push_files", "actions_run_trigger"]);
        } else {
          await host.setWriteMode!(work!.id, "read-only");
          expect(writeCalls).toEqual(["issue_write"]);
        }
        expect((await host.list()).accounts[0]?.writeMode).toBe("read-only");
        expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
      }
    } else expect(mounted.size).toBe(2);
    await expect(host.reconnect(personal!.id, "fixture-invalid")).rejects.toThrow();
    expect((await host.list()).accounts.find(row => row.id === personal!.id)?.state).toBe("connected");
    await host.reconnect(personal!.id, "fixture-pat-rotated");
    expect((await host.list()).accounts.find(row => row.id === personal!.id)?.id).toBe(personal!.id);
    if (observation) expect(await readThroughKernel(personal!.id)).toContain("personal-rotated");
    rejectNextOAuthRead = true;
    await expect(host.reconnect(work!.id)).rejects.toThrow();
    expect((await host.list()).accounts.find(row => row.id === work!.id)?.state).toBe("connected");
    rejectNextOAuthRead = false;
    expired.add("fixture-oauth-1");
    await host.reconnect(work!.id);
    expect(signedIn).toBe(3);
    await host.shutdown();
    if (daemon) {
      observation?.close();
      await stopDaemon();
      daemon = startDaemon();
      await vi.waitFor(async () => { observation = await factory(); }, { timeout: 5000 });
      expect((await observation!.resources.list("/ext/mcp/")).resources).toHaveLength(0);
    }
    host = createRemoteMcpConnections(options);
    expect((await host.list()).accounts.every(row => row.state === "connected")).toBe(true);
    if (observation) {
      await registerFixture();
      expect(await readThroughKernel(work!.id)).toContain("work-sample");
      // Put the encrypted token inside its refresh window before another cold
      // start; the MCP provider deliberately does not replay unknown writes.
      await host.shutdown();
      const file = join(root, "remote-mcp-connections.json");
      const stored = JSON.parse(await readFile(file, "utf8"));
      const account = stored.find((entry: { id: string }) => entry.id === work!.id);
      if (expanded) {
        // Older stored write approval cannot enable a newly broadened policy.
        account.githubMode = "read-write"; // Legacy Issue-only opt-in is not reused.
        account.githubWritePolicyVersion = 2;
        account.writeMode = "read-write";
        account.writePolicyVersion = 1;
      }
      const credential = JSON.parse(options.unseal(account.sealedToken));
      account.sealedToken = options.seal(JSON.stringify({ ...credential, expiresAtMs: Date.now() + 10 }));
      await writeFile(file, JSON.stringify(stored));
      host = createRemoteMcpConnections(options);
      const [first, second] = await Promise.all([host.list(), host.list()]);
      expect(first.accounts[0]?.state).toBe("connected");
      expect(second.accounts[0]?.state).toBe("connected");
      if (expanded) {
        expect(first.accounts[0]?.writeMode).toBe("read-only");
        expect(first.accounts[0]?.tools?.some(tool => tool.write)).toBe(false);
      }
      expect(refreshes).toBe(1);
      expect(await readThroughKernel(work!.id)).toContain("work-sample");
      expect(await readFile(file, "utf8")).not.toContain('"pendingRefresh":true');

      await host.shutdown();
      const afterRefresh = JSON.parse(await readFile(file, "utf8"));
      const rotated = afterRefresh.find((entry: { id: string }) => entry.id === work!.id);
      const current = JSON.parse(options.unseal(rotated.sealedToken));
      rotated.sealedToken = options.seal(JSON.stringify({ ...current, expiresAtMs: Date.now() + 10 }));
      await writeFile(file, JSON.stringify(afterRefresh));
      loseRefreshResponse = true;
      host = createRemoteMcpConnections(options);
      expect((await host.list()).accounts[0]?.state).toBe("needs-sign-in");
      await host.shutdown();
      host = createRemoteMcpConnections(options);
      expect((await host.list()).accounts[0]?.state).toBe("needs-sign-in");
      expect(refreshes).toBe(2); // No replay after a lost response or restart.
      loseRefreshResponse = false;
      await host.reconnect(work!.id);
      expect((await host.list()).accounts[0]?.state).toBe("connected");
      if (expanded) {
        const before = definitions[0]!;
        definitions = [];
        expect(await readThroughKernel(work!.id)).not.toContain("work-sample");
        await host.list();
        expect(await lookupTool(work!.id, "read_item")).toBeUndefined();
        definitions = [{ ...before, fingerprint: "b".repeat(64) }];
        expect((await host.list()).accounts[0]?.state).toBe("needs-sign-in");
        expect(await lookupTool(work!.id, "read_item")).toBeUndefined();
        await host.reconnect(work!.id);
        expect(await readThroughKernel(work!.id)).toContain("work-sample");
        // The second account is isolated and still bound to its old declaration.
        expect((await host.list()).accounts[1]?.state).toBe("needs-sign-in");
        definitions = [before]; // Restore the fixture's original declaration.
        await host.list();
      }
    }
    await host.disconnect(work!.id);
    expect((await host.list()).accounts).toEqual([personal]);
    if (observation) {
      expect((await observation.resources.list("/ext/mcp/")).resources.some(row => row.resource.includes(work!.id))).toBe(false);
      expect((await observation.resources.list("/ext/mcp/")).resources.some(row => row.resource.includes(personal!.id))).toBe(true);
      expect(await readThroughKernel(personal!.id)).toContain("personal-rotated");
      expect(await readThroughKernel(work!.id)).not.toContain("work-sample");
      expired.add("fixture-pat-rotated");
      expect(await readThroughKernel(personal!.id)).not.toContain("personal-rotated");
      await vi.waitFor(async () => expect((await host.list()).accounts[0]?.state).toBe("needs-sign-in"));
      expect((await observation.resources.list("/ext/mcp/")).resources).toHaveLength(0);
    } else expect([...mounted]).toEqual([`/ext/mcp/${personal!.id}/`]);
    expect(seenRequests).toContain("tools/list");
    expect(checks).toBeGreaterThan(4);
    expect(seenRequests).toContain("tools/call");
  } finally {
    await host.shutdown();
    observation?.close();
    await stopDaemon();
    await rm(root, { recursive: true, force: true });
  }
}, 35_000);
