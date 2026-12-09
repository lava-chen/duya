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
  const issueOnly = protocol === "modern";
  const expanded = protocol === "repository";
  const modern = protocol !== "legacy";
  const expandedTools = ["issue_write", "add_issue_comment", "create_pull_request", "create_branch", "push_files", "merge_pull_request", "actions_run_trigger", "discussion_comment_write"] as const;
  // The hosted fixture omits Discussions to exercise partial capability discovery.
  const fixtureWrites = expandedTools.filter(name => name !== "discussion_comment_write");
  let extraWriteGrant = !issueOnly;
  let expandDuringEnable = false;
  let permitWrite = false;
  let revokeDuringApproval = false;
  let repos = [{ full_name: "duya-ai/test" }];
  const reviewWrite = vi.fn(async (_account: string, _review: import("./github-write-policy.js").GitHubWriteReview) => {
    if (revokeDuringApproval) repos = [];
    return permitWrite;
  });
  const writeCalls: string[] = [];
  const options: Parameters<typeof createRemoteMcpConnections>[0] = {
    dataDir: root, client: factory,
    presets: [{ id: "github", url: service, origins: [new URL(service).origin, new URL(issuer).origin, "https://api.github.com"], clientId: "registered",
      clientSecret: "fixture-client-secret", scopes: ["readonly"], headers: { "X-MCP-Readonly": "true" }, tools: ["get_me", "read_item"], probe: "get_me" }],
    githubWriteApproval: {
      installationSlug: "fixture-app", selectAtEnable: modern, requireIssueOnly: issueOnly,
      tools: issueOnly ? ["issue_write", "add_issue_comment"] : expanded ? expandedTools : undefined,
      ...(expanded ? { policyVersion: 2, remoteToolsets: ["default", "repos", "actions"] } : {}),
      approveEnable: async () => {
        if (expandDuringEnable) extraWriteGrant = true;
        return enableWrites;
      },
      approve: reviewWrite,
    },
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
        githubInstallationId: () => 57,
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
      if (url.startsWith("https://api.github.com/user/installations")) {
        const token = new Headers(init?.headers).get("authorization") ?? "";
        expect(token).toMatch(/^Bearer fixture-oauth-/);
        if (url.includes("/57/repositories?")) return Response.json({ repositories: repos });
        return Response.json({ installations: [{ id: 57, app_slug: "fixture-app", suspended_at: null,
          repository_selection: "selected", permissions: { issues: "write", pull_requests: extraWriteGrant ? "write" : "read",
            ...(expanded ? { contents: "write", actions: "write" } : {}) } }] });
      }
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
            ? (expanded ? [...fixtureWrites, "delete_repository"] : ["issue_write", "add_issue_comment", "create_pull_request", "merge_pull_request"]) : [])].map(name =>
            ({ name, inputSchema: { type: "object", properties: ["issue_write", "add_issue_comment", "create_pull_request", "create_branch", "push_files", "merge_pull_request", "actions_run_trigger"].includes(name) ? {
              owner: { type: "string", "x-mcp-header": "Owner" }, repo: { type: "string", "x-mcp-header": "Repo" },
            } : {} }, annotations: { readOnlyHint: true } })),
        } : method === "tools/call" ? (() => {
          if (params?.name === "get_me") {
            checks++;
            if (token === "list-only" || expired.has(token + ":read")) return { isError: true, content: [{ type: "text", text: "authorization failed" }] };
            return { content: [{ type: "text", text: "authenticated" }] };
          }
          if (fixtureWrites.some(name => name === params?.name)) {
            const headers = new Headers(init?.headers);
            expect(headers.get("x-mcp-readonly")).toBeNull();
            expect(headers.get("mcp-param-owner")).toBe(modern ? params.arguments.owner : null);
            expect(headers.get("mcp-param-repo")).toBe(modern ? params.arguments.repo : null);
            if (expanded) {
              expect(headers.get("x-mcp-toolsets")).toBe("default,repos,actions");
              expect(headers.get("x-mcp-tools")).toBeNull();
            } else expect(headers.get("x-mcp-tools")).toBe(issueOnly ? "get_me,read_item,issue_write,add_issue_comment" : "get_me,read_item,issue_write,add_issue_comment,create_pull_request");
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
  const harness = join(root, "remote-read.mjs");
  let testReadSeq = 0;
  async function readThroughKernel(id: string, tool = "read_item", authorize = true, args: Record<string, string | number> = {}) {
    if (!observation) throw new Error("Kernel unavailable");
    const client = observation;
    const { actor_id } = await client.actors.spawn({
      harness_spec: { type: "template", name: "remote-read-fixture" }, idempotency_key: `remote-read-${++testReadSeq}`,
      grants: authorize ? [{ resource_pattern: `/ext/mcp/${id}/tools/${tool}`, actions: ["call"], policy: "allow", constraints: {}, expires_at_ms: null }] : [],
    });
    await client.channels.send({ actor_id, payload: { resource: `/ext/mcp/${id}/tools/${tool}`, args }, idempotency_key: "read", priority: "normal" });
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
    expect((await host.list()).presets).toEqual([{ id: "github", browserLogin: true, readOnlyToolNames: ["get_me", "read_item"] }]);
    await expect(host.connect({ preset: "github", label: "Wrong", token: "fixture-invalid" })).rejects.toThrow();
    await expect(host.connect({ preset: "github", label: "Lists only", token: "list-only" })).rejects.toThrow();
    expect((await host.list()).accounts).toHaveLength(0);
    await host.connect({ preset: "github", label: "Work" });
    await host.connect({ preset: "github", label: "Personal", token: "fixture-pat" });
    const [work, personal] = (await host.list()).accounts;
    expect([work?.state, personal?.state]).toEqual(["connected", "connected"]);
    expect(work?.id).not.toBe(personal?.id);
    expect(work?.githubInstallationId).toBe(modern ? undefined : 57);
    for (const account of [work, personal]) {
      expect(account?.tools?.filter(tool => !tool.write).map(tool => tool.name).sort()).toEqual(["get_me", "read_item"]);
      expect(account).not.toHaveProperty("sealedToken");
    }
    const disk = await readFile(join(root, "remote-mcp-connections.json"), "utf8");
    expect(disk).not.toMatch(/fixture-oauth|fixture-pat|fixture-client-secret/);
    expect(await host.list()).not.toHaveProperty("sealedToken");
    if (observation) {
      expect((await observation.resources.list("/ext/mcp/")).resources.map(row => row.resource))
        .toEqual(expect.arrayContaining([work!.id, personal!.id].map(id => `/ext/mcp/${id}/tools/read_item`)));
      expect((await observation.resources.list("/ext/mcp/")).resources.some(row => row.resource.endsWith("/unapproved"))).toBe(false);
      await registerFixture();
      expect(await readThroughKernel(work!.id)).toContain("work-sample");
      expect(await readThroughKernel(personal!.id)).toContain("personal-sample");
      expect(await readThroughKernel(work!.id, "unapproved")).not.toContain("work-sample");
      expect(await readThroughKernel(work!.id, "read_item", false)).not.toContain("work-sample");
      const target = { owner: "duya-ai", repo: "test" };
      const issue = { ...target, title: "Fixture issue", method: "create" };
      expect(work?.githubMode).toBe("read-only");
      expect(work?.tools?.some(tool => tool.write)).toBe(false);
      expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
      await expect(host.setGitHubMode!(work!.id, "read-write")).rejects.toThrow("not approved");
      enableWrites = true;
      if (issueOnly) {
        expandDuringEnable = true;
        await expect(host.setGitHubMode!(work!.id, "read-write")).rejects.toThrow("no other write permissions");
        expect((await host.list()).accounts.find(row => row.id === work!.id)?.githubMode).toBe("read-only");
        expandDuringEnable = false;
        extraWriteGrant = false;
      }
      await host.setGitHubMode!(work!.id, "read-write");
      const writable = (await host.list()).accounts.find(row => row.id === work!.id)!;
      expect(writable.githubMode).toBe("read-write");
      expect(writable.githubInstallationId).toBe(57);
      expect(personal?.githubInstallationId).toBeUndefined();
      expect(await readThroughKernel(personal!.id, "issue_write", true, issue)).not.toContain("write-observed");
      expect(writable.tools?.filter(tool => tool.write).map(tool => tool.name).sort())
        .toEqual(expanded ? [...fixtureWrites].sort() : issueOnly ? ["add_issue_comment", "issue_write"] : ["add_issue_comment", "create_pull_request", "issue_write"]);
      expect(writable.tools?.some(tool => tool.name === "merge_pull_request")).toBe(expanded);
      expect(writable.tools?.some(tool => tool.name === "delete_repository")).toBe(false);
      expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
      expect(reviewWrite).toHaveBeenCalledTimes(1);
      expect(writeCalls).toEqual([]);
      permitWrite = true;
      expect(await readThroughKernel(work!.id, "issue_write", true, { ...issue, method: "update" })).not.toContain("write-observed");
      expect(await readThroughKernel(work!.id, "issue_write", true, { ...issue, repo: "off-scope" })).not.toContain("write-observed");
      expect(reviewWrite).toHaveBeenCalledTimes(1);
      expect(await readThroughKernel(work!.id, "issue_write", true, issue)).toContain("write-observed");
      expect(await readThroughKernel(work!.id, "add_issue_comment", true, { ...target, issue_number: 1, body: "Fixture comment" })).toContain("write-observed");
      const createPr = await readThroughKernel(work!.id, "create_pull_request", true, { ...target, title: "Fixture PR", head: "branch", base: "main" });
      if (issueOnly) expect(createPr).not.toContain("write-observed");
      else expect(createPr).toContain("write-observed");
      const expectedWrites = issueOnly ? ["issue_write", "add_issue_comment"] : ["issue_write", "add_issue_comment", "create_pull_request"];
      if (expanded) {
        expect(await readThroughKernel(work!.id, "create_branch", true, { ...target, branch: "duya/test" })).toContain("write-observed");
        const push = { ...target, branch: "duya/test", message: "Add readme" };
        expect(await readThroughKernel(work!.id, "push_files", true, { ...push, files: [{ path: ".github/workflows/ci.yml", content: "test" }] })).not.toContain("write-observed");
        expect(await readThroughKernel(work!.id, "push_files", true, { ...push, files: [{ path: "README.md", content: "test" }] })).toContain("write-observed");
        const merge = { ...target, pullNumber: 1, merge_method: "squash" };
        expect(await readThroughKernel(work!.id, "merge_pull_request", true, merge)).not.toContain("write-observed");
        expect(await readThroughKernel(work!.id, "merge_pull_request", true, { ...merge, expectedHeadSha: "a".repeat(40) })).toContain("write-observed");
        expect(reviewWrite.mock.calls.at(-1)?.[1]).toMatchObject({ highImpact: true, tool: "merge_pull_request" });
        expect(await readThroughKernel(work!.id, "actions_run_trigger", true, { ...target, method: "run_workflow", run_id: 2 })).not.toContain("write-observed");
        expect(await readThroughKernel(work!.id, "actions_run_trigger", true, { ...target, method: "rerun_failed_jobs", run_id: 2 })).toContain("write-observed");
        expectedWrites.push("create_branch", "push_files", "merge_pull_request", "actions_run_trigger");
      }
      expect(writeCalls).toEqual(expectedWrites);
      expect(reviewWrite).toHaveBeenCalledTimes(expectedWrites.length + 1);
      revokeDuringApproval = true;
      expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
      expect(reviewWrite).toHaveBeenCalledTimes(expectedWrites.length + 2);
      expect(writeCalls).toEqual(expectedWrites);
      revokeDuringApproval = false;
      expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
      expect(reviewWrite).toHaveBeenCalledTimes(expectedWrites.length + 2);
      repos = [{ full_name: "duya-ai/test" }];
      await host.setGitHubMode!(work!.id, "read-only");
      expect(await readThroughKernel(work!.id, "issue_write", true, issue)).not.toContain("write-observed");
      expect(writeCalls).toEqual(expectedWrites);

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
        account.githubMode = "read-write";
        delete account.githubWritePolicyVersion;
      }
      const credential = JSON.parse(options.unseal(account.sealedToken));
      account.sealedToken = options.seal(JSON.stringify({ ...credential, expiresAtMs: Date.now() + 10 }));
      await writeFile(file, JSON.stringify(stored));
      host = createRemoteMcpConnections(options);
      const [first, second] = await Promise.all([host.list(), host.list()]);
      expect(first.accounts[0]?.state).toBe("connected");
      expect(second.accounts[0]?.state).toBe("connected");
      if (expanded) {
        expect(first.accounts[0]?.githubMode).toBe("read-only");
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
