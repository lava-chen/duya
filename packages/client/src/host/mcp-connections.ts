import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KernelClient } from "@duya-ai/client-sdk";
import { buildMcpToolResource, type McpRuntimeServerSpec } from "@duya/mcp";
import { McpOAuthCoordinator, type McpAuthInteractionDriver, type McpOAuthClientConfig, type McpTokenRecord } from "@duya/mcp/auth";
import { ensureMcpProviders, type McpHostHandle } from "./mcp.js";
import type { RemoteMcpAccount, RemoteMcpPort, RemoteMcpWriteMode } from "../browser-host/mcp-connection-port.js";
export type { RemoteMcpAccount, RemoteMcpPort } from "../browser-host/mcp-connection-port.js";

export type RemoteMcpToolReview = Readonly<{ tool: string; detail: string }>;

export type RemoteMcpPreset = {
  name?: string;
  fingerprint?: string;
  /** Prevent replay of single-use refresh tokens after a lost response. */
  rotatingRefreshTokens?: boolean;
  /** Opt in only with an upstream-enforced read-only mode for the same endpoint. */
  write?: { version: number; headers: Readonly<Record<string, string>>; readOnlyTransport?: boolean };
  id: string; url: string; origins: readonly string[]; clientId?: string; clientSecret?: string; scopes?: string[];
  /** A trusted host may supply a provider-specific token exchange transport. */
  oauthFetch?: (direct: typeof fetch) => typeof fetch;
  /** Dynamic registration is only enabled for explicitly reviewed providers. */
  dynamicRegistration?: boolean;
  allowPersonalToken?: boolean;
  clientMetadataDocument?: McpOAuthClientConfig["clientMetadataDocument"];
  /** Headers for the provider-enforced read-only endpoint when write mode is supported. */
  headers?: Readonly<Record<string, string>>;
  tools?: readonly string[];
  probe?: string;
};
type RecordV1 = {
  id: string; preset: string; label: string; auth: "oauth" | "pat"; sealedToken: string;
  fingerprint?: string;
  writeMode?: RemoteMcpWriteMode; writePolicyVersion?: number; pendingRefresh?: true;
};
type Options = {
  dataDir: string;
  presets?: readonly RemoteMcpPreset[];
  loadPresets?(): Promise<readonly RemoteMcpPreset[]>;
  client(): Promise<KernelClient>;
  seal(plaintext: string): string;
  unseal(ciphertext: string): string;
  authorize<T>(operation: (driver: McpAuthInteractionDriver, signal: AbortSignal) => Promise<T>, account: {
    id: string; preset: RemoteMcpPreset;
    get(url: string, signal: AbortSignal): Promise<unknown>;
  }): Promise<T>;
  fetchImpl?: typeof fetch;
  confirmWriteMode?(provider: string, account: string): Promise<boolean>;
  confirmSensitiveWrite?(provider: string, account: string, review: RemoteMcpToolReview, signal?: AbortSignal): Promise<boolean>;
};

const ownerPattern = /^duya-connection-[a-f0-9]{24}$/u;
const fetchTimeout = 15_000;
const maxConnections = 32;
const maxBytes = 1024 * 1024;
const isValidToken = (token: string | undefined): token is string => Boolean(token && token.length <= 4096 && /^[\x21-\x7e]+$/u.test(token));

export function createRemoteMcpConnections(options: Options): RemoteMcpPort & { toolResources(): Promise<string[]>; shutdown(): Promise<void> } {
  const storeFile = path.join(options.dataDir, "remote-mcp-connections.json");
  let host: { client: KernelClient; handle: McpHostHandle } | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  const accounts = new Map<string, RecordV1>();
  let loaded = false;
  const presets = new Map((options.presets ?? []).map(preset => [preset.id, preset]));
  const modeOf = (row: RecordV1): RemoteMcpWriteMode => {
    const policy = presets.get(row.preset)?.write;
    return policy && row.writeMode === "read-write" && row.writePolicyVersion === policy.version ? "read-write" : "read-only";
  };
  const oauth = new Map<string, { coordinator: McpOAuthCoordinator; config: McpOAuthClientConfig; mode: RemoteMcpWriteMode }>();
  let tokenWrites: Promise<unknown> = Promise.resolve();
  // Coalesce concurrent in-flight loadPresets calls without caching stale results across ticks.
  let inflightPresets: Promise<readonly RemoteMcpPreset[]> | undefined;
  const loadPresetsNow = (): Promise<readonly RemoteMcpPreset[]> => {
    if (!inflightPresets) {
      let pending: Promise<readonly RemoteMcpPreset[]>;
      try {
        pending = options.loadPresets!();
      } catch (error) {
        return Promise.reject(error);
      }
      const tracked = pending.finally(() => {
        if (inflightPresets === tracked) inflightPresets = undefined;
      });
      inflightPresets = tracked;
    }
    return inflightPresets;
  };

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
          (row.writeMode !== undefined && row.writeMode !== "read-only" && row.writeMode !== "read-write") ||
          (row.writePolicyVersion !== undefined && (!Number.isSafeInteger(row.writePolicyVersion) || row.writePolicyVersion < 1)) ||
          (row.fingerprint !== undefined && !/^[a-f0-9]{64}$/u.test(row.fingerprint)) ||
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
        // A provider may rotate the credential even if the response never arrives.
        // Leave a durable marker before sending it, so a dead process never replays it.
        prepareRefresh: preset.rotatingRefreshTokens ? async id => {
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
    const task = queue.then(async () => {
      if (closed) throw new Error("Connection manager has stopped.");
      load();
      if (options.loadPresets) {
        const available = await loadPresetsNow();
        const next = new Map(available.map(preset => [preset.id, preset]));
        for (const row of accounts.values()) {
          if (presets.get(row.preset)?.fingerprint !== next.get(row.preset)?.fingerprint || !next.has(row.preset)) {
            oauth.delete(row.id);
            await host?.handle.removeSource(row.id);
          }
        }
        presets.clear();
        for (const [id, preset] of next) presets.set(id, preset);
      }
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
        client, dataDir: options.dataDir, allowStdio: false, socketPath: path.join(options.dataDir, "remote-mcp-provider.sock"),
        oauthFor: spec => oauth.get(spec.id),
        beforeToolCall: async ({ serverId, toolName, args, signal }) => {
          const row = accounts.get(serverId);
          const preset = row && presets.get(row.preset);
          if (!row || !preset || row.fingerprint !== preset.fingerprint || row.pendingRefresh) {
            throw new Error("Connector account is not available.");
          }
          const stillInstalled = async () => !options.loadPresets ||
            (await loadPresetsNow()).some(candidate => candidate.id === row.preset && candidate.fingerprint === row.fingerprint);
          if (!await stillInstalled()) throw new Error("Connector definition changed or was disabled.");
          const binding = oauth.get(serverId);
          if (!binding || binding.mode !== modeOf(row)) throw new Error("Connector permissions changed; search again.");
          if (!preset.write || binding.mode === "read-only") return;
          // A writable upstream is not made read-only by annotations. Without
          // trusted per-operation risk metadata, every call on it is unknown risk.
          signal?.throwIfAborted();
          const payload = JSON.stringify(args, null, 2).replace(/[\p{Cf}\u2028\u2029]/gu,
            char => "\\u" + char.codePointAt(0)!.toString(16).padStart(4, "0"));
          const detail = payload.length <= 6_000 ? payload :
            payload.slice(0, 6_000) + "\n\nPreview truncated. Review all arguments before confirming. SHA-256: " +
              createHash("sha256").update(JSON.stringify(args)).digest("hex");
          const tool = JSON.stringify(toolName).replace(/[\p{Cf}\u2028\u2029]/gu, "");
          if (!await options.confirmSensitiveWrite?.(preset.name ?? preset.id, row.label, { tool, detail }, signal)) {
            throw new Error("Connector operation was not approved.");
          }
          signal?.throwIfAborted();
          if (!await stillInstalled()) throw new Error("Connector definition changed or was disabled.");
          signal?.throwIfAborted();
          const current = accounts.get(serverId);
          if (!current || current.pendingRefresh || modeOf(current) !== "read-write" || oauth.get(serverId) !== binding) {
            throw new Error("Connector permissions changed; search again.");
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
    if (!preset || row.fingerprint !== preset.fingerprint || row.auth === "pat" && preset.allowPersonalToken === false) return;
    const token = getToken(row.id);
    if (!token) return;
    const mode = modeOf(row);
    oauth.set(row.id, { ...makeOAuth(row, preset), mode });
    const headers = mode === "read-write" ? preset.write?.headers : preset.headers;
    const noReadOnlyTransport = mode === "read-only" && preset.write?.readOnlyTransport === false;
    const spec: McpRuntimeServerSpec = {
      id: row.id, displayName: `${preset.name ?? preset.id} · ${row.label}`, enabled: true, origin: { kind: "user" },
      startupPolicy: "eager", startupTimeoutMs: fetchTimeout, requestTimeoutMs: 30_000,
      restrictToTools: noReadOnlyTransport ? [] : preset.write ? undefined : preset.tools,
      connectorToolMode: preset.write || preset.fingerprint ? mode : undefined,
      readinessProbeTool: noReadOnlyTransport || (preset.fingerprint && mode === "read-write") ? undefined : preset.probe,
      transport: { type: "streamable-http", url: preset.url,
        headers },
    };
    await (await startHost()).replaceSource(row.id, [spec]);
  }

  async function verifiedMount(id: string) {
    await mount(accounts.get(id)!);
    if (!host?.handle.mountController.getMountedPrefixes().has(id)) {
      throw new Error("The service did not accept the credential or expose its tool catalog.");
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
      signal.throwIfAborted();
      // A fresh grant never silently retains write mode.
      await changeToken(row.id, async () => newToken, {
        id: row.id, preset: row.preset, label: row.label, auth: row.auth, fingerprint: preset.fingerprint,
      }, committed);
      // Only complete browser sign-in once the service accepts the new credential.
      await verifiedMount(row.id);
    }, {
      id: row.id, preset,
      async get(url, signal) {
        const current = accounts.get(row.id);
        if (!current || current.fingerprint !== preset.fingerprint || presets.get(row.preset)?.fingerprint !== preset.fingerprint ||
            new URL(url).protocol !== "https:") throw new Error("Connection changed during setup.");
        const token = getToken(row.id);
        if (!token) throw new Error("Account unavailable.");
        const response = await safeFetch(preset)(url, { method: "GET", signal, cache: "no-store",
          headers: { Authorization: "Bearer " + token.accessToken, Accept: "application/json" } });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Account setup check failed.");
        }
        return response.json();
      },
    });
  }

  async function remove(id: string) {
    await host?.handle.removeSource(id);
    oauth.delete(id);
    await changeToken(id, async () => null);
  }

  return {
    // Only grant the exact bindings owned by this Host. Names from the shared Kernel are not proof of ownership.
    toolResources: () => run(async () => {
      for (const row of accounts.values()) await restoreAccount(row).catch(() => {});
      const handle = host?.handle;
      if (!handle) return [];
      const mounted = handle.mountController.getMountedPrefixes();
      return [...accounts.values()].flatMap(row => {
        if (!mounted.has(row.id) || row.pendingRefresh || !presets.get(row.preset)?.fingerprint ||
            presets.get(row.preset)?.fingerprint !== row.fingerprint) return [];
        return (handle.manager.getCatalog(row.id)?.tools ?? []).flatMap(tool => {
          const binding = handle.manager.getToolBinding(row.id, tool.name);
          return binding ? [buildMcpToolResource(row.id, tool.name, binding)] : [];
        });
      });
    }),
    list: (refreshPreset) => run(async () => {
      // First read after Desktop startup restores only accounts explicitly connected before.
      for (const row of accounts.values()) await restoreAccount(row).catch(() => {});
      if (host && refreshPreset) {
        const handle = host.handle;
        await Promise.all([...accounts.values()].filter(row => row.preset === refreshPreset &&
          handle.mountController.getMountedPrefixes().has(row.id)).map(row => handle.manager.refreshCatalog(row.id)));
        await handle.mountController.flush();
      }
      return { presets: [...presets.values()].map(p => ({ id: p.id, name: p.name, browserLogin: !!(p.clientId || p.dynamicRegistration || p.clientMetadataDocument), readOnlyToolNames: p.tools })),
        accounts: [...accounts.values()].map(row => {
          const { id, preset, label, auth, pendingRefresh } = row;
          const policy = presets.get(preset)?.write;
          const snap = host?.handle.listServers().find(item => item.id === id);
          const state: RemoteMcpAccount["state"] = pendingRefresh || (presets.has(preset) && presets.get(preset)?.fingerprint !== row.fingerprint)
            ? "needs-sign-in" : host?.handle.mountController.getMountedPrefixes().has(id) ? "connected"
            : /auth|HTTP (401|403)/iu.test(snap?.lastError ?? "") ? "needs-sign-in" : "unavailable";
          const tools = state === "connected" ? host?.handle.manager.getCatalog(id)?.tools
            .filter(tool => host?.handle.manager.getToolBinding(id, tool.name))
            .map(({ name, description, annotations }) => ({ name, description: description?.trim().slice(0, 500) || undefined,
              ...(modeOf(row) === "read-write" && (annotations?.readOnlyHint !== true || annotations.destructiveHint === true) ? { write: true as const } : {}) })) : undefined;
          return { id, preset, label, auth, state, tools,
            ...(auth === "oauth" && policy ? { writeMode: modeOf(row) } : {}) };
        }) };
    }),
    connect: input => run(async () => {
      const preset = presets.get(input.preset);
      const label = input.label.trim();
      const token = input.token?.trim();
      if (!preset || !label || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label) || accounts.size >= maxConnections ||
          (input.token !== undefined && (preset.allowPersonalToken === false || !isValidToken(token)))) throw new Error("Invalid MCP connection.");
      const row = { id: "duya-connection-" + randomBytes(12).toString("hex"), preset: preset.id, label,
        auth: token ? "pat" as const : "oauth" as const, fingerprint: preset.fingerprint };
      try {
        if (token) {
          await changeToken(row.id, async () => ({ accessToken: token }), row);
          await verifiedMount(row.id);
        } else await login(row, preset);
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
        else {
          if (token) await changeToken(id, async () => ({ accessToken: token }), undefined, committed);
          await verifiedMount(id);
        }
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
    setWriteMode: (id, mode) => run(async () => {
      const row = accounts.get(id);
      const preset = row && presets.get(row.preset);
      const policy = preset?.write;
      if (!row || !preset || !policy || row.auth !== "oauth" || (mode !== "read-only" && mode !== "read-write")) {
        throw new Error("This connector does not support write mode.");
      }
      if (modeOf(row) === mode) return;
      if (mode === "read-write") {
        if (!oauth.has(id) || row.pendingRefresh) throw new Error("Connector account is not connected.");
        if (!await options.confirmWriteMode?.(preset.name ?? preset.id, row.label)) throw new Error("Connector writes were not enabled.");
      }
      const persistMode = (nextMode: RemoteMcpWriteMode) => {
        const task = tokenWrites.then(() => {
          const latest = accounts.get(id);
          if (!latest) throw new Error("Connector account is not connected.");
          const next = new Map(accounts);
          next.set(id, { ...latest, writeMode: nextMode, writePolicyVersion: nextMode === "read-write" ? policy.version : undefined });
          write(next);
        });
        tokenWrites = task.catch(() => {});
        return task;
      };
      // Persist revocation before remounting even if the service is offline.
      await persistMode(mode);
      await host?.handle.removeSource(id);
      try {
        await verifiedMount(id);
      } catch (error) {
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
