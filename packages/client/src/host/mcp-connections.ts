import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { McpRuntimeServerSpec } from "@duya/mcp";
import { McpOAuthCoordinator, type McpAuthInteractionDriver, type McpOAuthClientConfig, type McpTokenRecord } from "@duya/mcp/auth";
import { githubRepository, githubBaselineWriteTools, githubWriteTools, reviewGitHubWrite, type GitHubWriteReview, type GitHubWriteTool } from "./github-write-policy.js";
import { isGitHubInstallationId, verifyGitHubInstallation } from "./github-installation.js";
export type { GitHubWriteReview } from "./github-write-policy.js";
import { ensureMcpProviders, type McpHostHandle } from "./mcp.js";
import type { RemoteMcpAccount, RemoteMcpPort } from "../browser-host/mcp-connection-port.js";
export type { RemoteMcpAccount, RemoteMcpPort } from "../browser-host/mcp-connection-port.js";

export type RemoteMcpPreset = {
  id: string; url: string; origins: readonly string[]; clientId?: string; clientSecret?: string; scopes?: string[];
  /** A trusted host may supply a provider-specific token exchange transport. */
  oauthFetch?: (direct: typeof fetch) => typeof fetch;
  /** Dynamic registration is only enabled for explicitly reviewed providers. */
  dynamicRegistration?: boolean;
  allowPersonalToken?: boolean;
  clientMetadataDocument?: McpOAuthClientConfig["clientMetadataDocument"];
  headers?: Readonly<Record<string, string>>;
  tools?: readonly string[];
  probe?: string;
};
type RecordV1 = { id: string; preset: string; label: string; auth: "oauth" | "pat"; sealedToken: string; githubInstallationId?: number; githubMode?: "read-only" | "read-write"; githubWritePolicyVersion?: number; pendingRefresh?: true };
type InteractionDriver = McpAuthInteractionDriver & { githubInstallationId?(): number | undefined };
type Options = {
  dataDir: string;
  presets: readonly RemoteMcpPreset[];
  client(): Promise<KernelClient>;
  seal(plaintext: string): string;
  unseal(ciphertext: string): string;
  authorize<T>(operation: (driver: InteractionDriver, signal: AbortSignal) => Promise<T>): Promise<T>;
  fetchImpl?: typeof fetch;
  githubWriteApproval?: {
    installationSlug: string;
    tools?: readonly GitHubWriteTool[];
    selectAtEnable?: boolean;
    requireIssueOnly?: boolean;
    /** Bumping this revision invalidates old write opt-ins instead of silently growing authority. */
    policyVersion?: number;
    /** Remote feature availability varies; local allowlist stays authoritative. */
    remoteToolsets?: readonly string[];
    approveEnable(account: string): Promise<boolean>;
    approve(account: string, review: GitHubWriteReview, signal?: AbortSignal): Promise<boolean>;
  };
};

const ownerPattern = /^duya-connection-[a-f0-9]{24}$/u;
const fetchTimeout = 15_000;
const maxConnections = 32;
const maxBytes = 1024 * 1024;
const isValidToken = (token: string | undefined): token is string => Boolean(token && token.length <= 4096 && /^[\x21-\x7e]+$/u.test(token));

export function createRemoteMcpConnections(options: Options): RemoteMcpPort & { shutdown(): Promise<void> } {
  const storeFile = path.join(options.dataDir, "remote-mcp-connections.json");
  let host: { client: KernelClient; handle: McpHostHandle } | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  const accounts = new Map<string, RecordV1>();
  let loaded = false;
  const writeTools = options.githubWriteApproval?.tools ?? githubBaselineWriteTools;
  const version = options.githubWriteApproval?.policyVersion;
  const modeOf = (row: RecordV1) =>
    row.githubMode === "read-write" && row.githubWritePolicyVersion === version ? "read-write" : "read-only";
  const presets = new Map(options.presets.map(preset => [preset.id, preset]));
  const oauth = new Map<string, { coordinator: McpOAuthCoordinator; config: McpOAuthClientConfig }>();
  let tokenWrites: Promise<unknown> = Promise.resolve();

  function load() {
    if (loaded) return;
    try {
      const stat = fs.lstatSync(storeFile);
      if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid connection store.");
      const parsed: unknown = JSON.parse(fs.readFileSync(storeFile, "utf8"));
      if (!Array.isArray(parsed) || parsed.length > maxConnections) throw new Error("Invalid connection store.");
      for (const row of parsed) {
        if (!row || typeof row.id !== "string" || !ownerPattern.test(row.id) || typeof row.label !== "string" ||
          typeof row.preset !== "string" || !["pat", "oauth"].includes(row.auth) || typeof row.sealedToken !== "string" ||
          (row.githubInstallationId !== undefined && !isGitHubInstallationId(row.githubInstallationId)) ||
          (row.githubMode !== undefined && row.githubMode !== "read-only" && row.githubMode !== "read-write") ||
          (row.githubWritePolicyVersion !== undefined && (!Number.isSafeInteger(row.githubWritePolicyVersion) || row.githubWritePolicyVersion < 1)) ||
          (row.pendingRefresh !== undefined && row.pendingRefresh !== true) || accounts.has(row.id)) throw new Error("Invalid connection store.");
        accounts.set(row.id, row);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { accounts.clear(); throw error; }
    }
    loaded = true;
  }

  function write(next: Map<string, RecordV1>) {
    const bytes = JSON.stringify([...next.values()]);
    if (Buffer.byteLength(bytes) > maxBytes) throw new Error("Connection store is full.");
    fs.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    const temp = storeFile + "." + randomBytes(8).toString("hex");
    try {
      fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(temp, storeFile);
    } finally { fs.rmSync(temp, { force: true }); }
    accounts.clear();
    for (const row of next.values()) accounts.set(row.id, row);
  }

  function getToken(id: string): McpTokenRecord | null {
    const entry = accounts.get(id);
    if (!entry || entry.pendingRefresh) return null;
    const record = JSON.parse(options.unseal(entry.sealedToken)) as McpTokenRecord;
    if (!record.accessToken || /[\r\n]/u.test(record.accessToken)) throw new Error("Invalid stored MCP credential.");
    return record;
  }

  function changeToken(id: string, updater: (current: McpTokenRecord | null) => Promise<McpTokenRecord | null>,
    draft?: Omit<RecordV1, "sealedToken">,
    committed?: (previous: RecordV1 | undefined, next: RecordV1 | undefined) => void) {
    const task = tokenWrites.then(async () => {
      const current = accounts.get(id);
      if (!current && !draft) return null; // A refresh cannot restore a disconnected account.
      const token = await updater(getToken(id));
      const next = new Map(accounts);
      if (token) {
        const { pendingRefresh: _, ...record } = draft ?? current!;
        next.set(id, { ...record, sealedToken: options.seal(JSON.stringify(token)) });
      }
      else next.delete(id);
      write(next);
      committed?.(current, next.get(id));
      return token;
    });
    tokenWrites = task.catch(() => {});
    return task;
  }

  function safeFetch(preset: RemoteMcpPreset): typeof fetch {
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (!preset.origins.includes(url.origin) || url.username || url.password) {
        throw new Error("Connector refused a request to an unapproved host.");
      }
      const deadline = AbortSignal.timeout(fetchTimeout);
      return (options.fetchImpl ?? fetch)(input, { ...init, redirect: "error",
        signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline });
    };
  }

  function makeOAuth(row: Omit<RecordV1, "sealedToken">, preset: RemoteMcpPreset, stageLogin = false) {
    const config: McpOAuthClientConfig = { serverId: row.id, serverUrl: preset.url, accountKey: row.id, clientId: preset.clientId, clientSecret: preset.clientSecret, clientMetadataDocument: preset.clientMetadataDocument,
      allowDynamicRegistration: preset.dynamicRegistration === true, scopes: preset.scopes ?? [] };
    let staged: McpTokenRecord | null = null;
    const coordinator = new McpOAuthCoordinator({
      fetchImpl: preset.oauthFetch?.(safeFetch(preset)) ?? safeFetch(preset),
      store: stageLogin ? {
        read: async () => staged,
        modify: async (_id, fn) => { staged = await fn(staged); return staged; },
        delete: async () => { staged = null; },
      } : {
        read: async id => getToken(id),
        modify: (id, fn) => changeToken(id, fn),
        // A GitHub exchange may rotate the credential even if the response never arrives.
        // Leave a durable marker before sending it, so a dead process never replays it.
        prepareRefresh: row.preset === "github" ? async id => {
          const next = new Map(accounts);
          next.set(id, { ...next.get(id)!, pendingRefresh: true });
          write(next);
        } : undefined,
        delete: async id => { await changeToken(id, async () => null); },
      },
    });
    return { coordinator, config };
  }

  function run<T>(action: () => Promise<T>): Promise<T> {
    const task = queue.then(() => {
      if (closed) throw new Error("Connection manager has stopped.");
      load();
      return action();
    });
    queue = task.catch(() => {});
    return task;
  }

  async function startHost() {
    if (host) return host.handle;
    const client = await options.client();
    try {
      const handle = await ensureMcpProviders({
        client, dataDir: options.dataDir, socketPath: path.join(options.dataDir, "remote-mcp-provider.sock"),
        oauthFor: spec => oauth.get(spec.id),
        beforeToolCall: async ({ serverId, toolName, args, signal }) => {
          const row = accounts.get(serverId);
          if (row?.preset === "github" && toolName === "actions_get" &&
              !["get_workflow", "get_workflow_run", "get_workflow_job", "get_workflow_run_usage"].includes(String(args.method))) {
            throw new Error("This GitHub Actions query is not enabled; signed URLs and artifact downloads are excluded.");
          }
          if (!githubWriteTools.includes(toolName as GitHubWriteTool)) return;
          if (!options.githubWriteApproval || !writeTools.includes(toolName as GitHubWriteTool) || row?.preset !== "github" || row.auth !== "oauth" || modeOf(row) !== "read-write") {
            throw new Error("GitHub writes are disabled for this account.");
          }
          const { installationSlug: native, requireIssueOnly } = options.githubWriteApproval;
          const initialBinding = oauth.get(serverId);
          // Parse and validate arguments before network or UI activity.
          const repo = typeof args.owner === "string" && typeof args.repo === "string"
            ? githubRepository(args.owner + "/" + args.repo) : undefined;
          const review = reviewGitHubWrite(toolName as GitHubWriteTool, args, repo ? [repo] : []);
          const recheck = async () => {
            const binding = oauth.get(serverId);
            if (!binding || !row.githubInstallationId) throw new Error("GitHub installation is not authorized.");
            const token = await binding.coordinator.resolveAccessToken(binding.config, { signal });
            await verifyGitHubInstallation(safeFetch(presets.get(row.preset)!), token, native, row.githubInstallationId, signal, review, requireIssueOnly);
          };
          await recheck();
          signal?.throwIfAborted();
          if (!await options.githubWriteApproval.approve(row.label, review, signal)) {
            throw new Error("GitHub write was not approved.");
          }
          signal?.throwIfAborted();
          await recheck(); // GitHub selection can change while the approval dialog is open.
          signal?.throwIfAborted();
          const current = accounts.get(serverId);
          if (!current || modeOf(current) !== "read-write" || oauth.get(serverId) !== initialBinding || current.githubInstallationId !== row.githubInstallationId) {
            throw new Error("GitHub permissions changed; retry the operation.");
          }
        },
        // Every transport uses a reviewed preset and rejects redirects before sending credentials.
        fetchImpl: (input, init) => {
          const target = new URL(input instanceof Request ? input.url : input.toString());
          const preset = [...presets.values()].find(item => new URL(item.url).href === target.href);
          if (!preset) throw new Error("Unapproved MCP endpoint.");
          return safeFetch(preset)(input, init);
        },
      });
      host = { client, handle };
      return handle;
    } catch (error) { client.close(); throw error; }
  }

  async function mount(row: RecordV1) {
    const preset = presets.get(row.preset);
    if (!preset || row.auth === "pat" && preset.allowPersonalToken === false) return;
    const token = getToken(row.id);
    if (!token) return;
    oauth.set(row.id, makeOAuth(row, preset));
    const writeEnabled = options.githubWriteApproval && row.preset === "github" && row.auth === "oauth" && row.githubInstallationId && modeOf(row) === "read-write";
    const headers = { ...preset.headers };
    const allowedTools = writeEnabled ? [...preset.tools ?? [], ...writeTools] : preset.tools;
    if (writeEnabled) {
      delete headers["X-MCP-Readonly"];
      // Request the exact reviewed list from GitHub, including the context
      // tool get_me used by our readiness probe.
      const remoteSets = options.githubWriteApproval?.remoteToolsets;
      if (remoteSets?.length) headers["X-MCP-Toolsets"] = remoteSets.join(",");
      else headers["X-MCP-Tools"] = allowedTools!.join(",");
    }
    const spec: McpRuntimeServerSpec = {
      id: row.id, displayName: `${preset.id === "github" ? "GitHub" : preset.id} · ${row.label}`, enabled: true, origin: { kind: "user" },
      startupPolicy: "eager", startupTimeoutMs: fetchTimeout, requestTimeoutMs: 30_000,
      restrictToTools: allowedTools, readinessProbeTool: preset.probe,
      transport: { type: "streamable-http", url: preset.url,
        headers },
    };
    await (await startHost()).replaceSource(row.id, [spec]);
  }

  async function verifiedMount(id: string) {
    await mount(accounts.get(id)!);
    if (!host?.handle.mountController.getMountedPrefixes().has(id)) {
      throw new Error("The service did not accept the credential or expose the approved tools.");
    }
  }

  async function restoreAccount(row: RecordV1) {
    if (!host?.handle.manager.getSnapshot(row.id)) await mount(row);
  }

  async function login(row: Omit<RecordV1, "sealedToken">, preset: RemoteMcpPreset,
    committed?: (previous: RecordV1 | undefined, next: RecordV1 | undefined) => void) {
    if (!preset.clientId && !preset.dynamicRegistration && !preset.clientMetadataDocument) {
      throw new Error("Browser sign-in requires a registered OAuth client for this service.");
    }
    // Fail before opening a browser if the system cannot protect credentials.
    options.seal("{}");
    const { coordinator, config } = makeOAuth(row, preset, true);
    const probe = await safeFetch(preset)(preset.url, { method: "GET" });
    const challenge = probe.headers.get("www-authenticate");
    await probe.body?.cancel().catch(() => {});
    await options.authorize(async (driver, signal) => {
      const newToken = await coordinator.login(config, {
      redirectUri: driver.redirectUri,
      authorize: (request, abort) => {
        const url = new URL(request.authorizationUrl);
        if (!preset.origins.includes(url.origin) || url.username || url.password) {
          throw new Error("Connector refused an unapproved authorization page.");
        }
        return driver.authorize(request, abort);
      },
      }, { wwwAuthenticateHeader: challenge, signal });
      const slug = row.preset === "github" && options.githubWriteApproval?.installationSlug;
      let githubInstallationId: number | undefined;
      if (slug && !options.githubWriteApproval?.selectAtEnable) {
        const installationId = driver.githubInstallationId?.();
        if (!isGitHubInstallationId(installationId)) throw new Error("GitHub did not confirm the repository selection.");
        await verifyGitHubInstallation(safeFetch(preset), newToken.accessToken, slug, installationId, signal);
        githubInstallationId = installationId;
      }
      signal.throwIfAborted();
      // A fresh grant never silently retains write mode or an older installation.
      await changeToken(row.id, async () => newToken, {
        id: row.id, preset: row.preset, label: row.label, auth: row.auth, githubInstallationId,
      }, committed);
    });
  }

  async function remove(id: string) {
    await host?.handle.removeSource(id);
    oauth.delete(id);
    await changeToken(id, async () => null);
  }

  return {
    list: () => run(async () => {
      // First read after Desktop startup restores only accounts explicitly connected before.
      for (const row of accounts.values()) await restoreAccount(row).catch(() => {});
      return { presets: [...presets.values()].map(p => ({ id: p.id, browserLogin: !!(p.clientId || p.dynamicRegistration || p.clientMetadataDocument), readOnlyToolNames: p.tools })),
        accounts: [...accounts.values()].map(row => {
          const { id, preset, label, auth, githubInstallationId, pendingRefresh } = row;
          const snap = host?.handle.listServers().find(item => item.id === id);
          const state: RemoteMcpAccount["state"] = pendingRefresh ? "needs-sign-in" : host?.handle.mountController.getMountedPrefixes().has(id) ? "connected"
            : /auth|HTTP (401|403)/iu.test(snap?.lastError ?? "") ? "needs-sign-in" : "unavailable";
          const tools = state === "connected" ? host?.handle.manager.getCatalog(id)?.tools
            .filter(tool => host?.handle.manager.getToolBinding(id, tool.name))
            .map(({ name, description }) => ({ name, description: description?.trim().slice(0, 500) || undefined,
              ...(preset === "github" && githubWriteTools.includes(name as GitHubWriteTool) ? { write: true as const } : {}) })) : undefined;
          return { id, preset, label, auth, state, tools,
            ...(preset === "github" && auth === "oauth" && options.githubWriteApproval?.installationSlug &&
              (githubInstallationId || options.githubWriteApproval.selectAtEnable) ?
              { githubInstallationId, githubMode: modeOf(row) } : {}) };
        }) };
    }),
    connect: input => run(async () => {
      const preset = presets.get(input.preset);
      const label = input.label.trim();
      const token = input.token?.trim();
      if (!preset || !label || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label) || accounts.size >= maxConnections ||
          (input.token !== undefined && (preset.allowPersonalToken === false || !isValidToken(token)))) throw new Error("Invalid MCP connection.");
      const row = { id: "duya-connection-" + randomBytes(12).toString("hex"), preset: preset.id, label,
        auth: token ? "pat" as const : "oauth" as const };
      try {
        if (token) await changeToken(row.id, async () => ({ accessToken: token }), row);
        else await login(row, preset);
        await verifiedMount(row.id);
      } catch (error) {
        await remove(row.id);
        throw error;
      }
    }),
    reconnect: (id, replacementToken) => run(async () => {
      const row = accounts.get(id);
      const preset = row && presets.get(row.preset);
      if (!row || !preset) throw new Error("Unknown MCP connection.");
      const token = replacementToken?.trim();
      if (replacementToken !== undefined && (row.auth !== "pat" || preset.allowPersonalToken === false || !isValidToken(token))) {
        throw new Error("Invalid replacement token.");
      }
      await host?.handle.removeSource(id);
      let prior: RecordV1 | undefined, attempted: RecordV1 | undefined;
      const committed = (previous: RecordV1 | undefined, next: RecordV1 | undefined) => {
        prior = previous; attempted = next;
      };
      try {
        if (row.auth === "oauth") await login(row, preset, committed);
        else if (token) await changeToken(id, async () => ({ accessToken: token }), undefined, committed);
        await verifiedMount(id);
      } catch (error) {
        await host?.handle.removeSource(id);
        const restore = tokenWrites.then(() => {
          // Roll back only our failed credential probe. Never replace a newer
          // or possibly rotated credential with this operation's snapshot.
          if (prior && attempted && accounts.get(id) === attempted) {
            const next = new Map(accounts);
            next.set(id, prior);
            write(next);
          }
        });
        tokenWrites = restore.catch(() => {});
        await restore;
        const latest = accounts.get(id);
        if (latest) await restoreAccount(latest).catch(() => {});
        throw error;
      }
    }),
    setGitHubMode: (id, mode) => run(async () => {
      const row = accounts.get(id);
      const approval = options.githubWriteApproval;
      if (!approval || row?.preset !== "github" || row.auth !== "oauth" || (!row.githubInstallationId && !approval.selectAtEnable) ||
          (mode !== "read-only" && mode !== "read-write")) throw new Error("GitHub writable installation is not authorized.");
      if (modeOf(row) === mode) return;
      let installationId = row.githubInstallationId;
      if (mode === "read-write") {
        const binding = oauth.get(id);
        if (!binding) throw new Error("GitHub account is not connected.");
        const token = await binding.coordinator.resolveAccessToken(binding.config);
        installationId = await verifyGitHubInstallation(safeFetch(presets.get("github")!), token, approval.installationSlug,
          installationId, undefined, undefined, approval.requireIssueOnly, approval.remoteToolsets ? writeTools : undefined);
        if (!await approval.approveEnable(row.label)) throw new Error("GitHub write access was not approved.");
        // Permission approval can outlive the GitHub installation grant.
        const currentToken = await binding.coordinator.resolveAccessToken(binding.config);
        await verifyGitHubInstallation(safeFetch(presets.get("github")!), currentToken, approval.installationSlug,
          installationId, undefined, undefined, approval.requireIssueOnly, approval.remoteToolsets ? writeTools : undefined);
      }
      const persistMode = (nextMode: "read-only" | "read-write") => {
        const task = tokenWrites.then(() => {
          const latest = accounts.get(id);
          if (!latest) throw new Error("GitHub account is not connected.");
          const next = new Map(accounts);
          next.set(id, { ...latest, githubInstallationId: installationId, githubMode: nextMode, githubWritePolicyVersion: nextMode === "read-write" ? version : undefined });
          write(next);
        });
        tokenWrites = task.catch(() => {});
        return task;
      };
      // Persist denial before remounting even if GitHub is offline.
      await persistMode(mode);
      await host?.handle.removeSource(id);
      try {
        await verifiedMount(id);
        const isMounted = (name: GitHubWriteTool) => Boolean(host?.handle.manager.getToolBinding(id, name));
        if (mode === "read-write" && !(approval.remoteToolsets ? writeTools.some(isMounted) : writeTools.every(isMounted))) {
          throw new Error("GitHub did not make any reviewed write tools available.");
        }
      }
      catch (error) {
        await host?.handle.removeSource(id);
        if (mode === "read-write") { await persistMode("read-only"); await verifiedMount(id).catch(() => {}); }
        throw error;
      }
    }),
    disconnect: id => run(async () => {
      if (!accounts.has(id)) throw new Error("Unknown MCP connection.");
      await remove(id);
    }),
    async shutdown() {
      closed = true;
      await queue;
      try { await host?.handle.stop(); }
      finally { await tokenWrites; host?.client.close(); host = undefined; }
    },
  };
}
