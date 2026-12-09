import { isLoopbackOrPrivateHostname } from "../schema/config.js";
import { McpError } from "../schema/errors.js";
import type {
  McpAuthInteractionDriver,
  McpAuthorizationServerMetadata,
  McpOAuthClientConfig,
  McpProtectedResourceMetadata,
  McpTokenRecord,
  McpTokenStore,
} from "./types.js";

const REFRESH_WINDOW_MS = 5 * 60 * 1000; // Refresh proactively 5 minutes before expiry.
const REFRESH_DEADLINE_MS = 60_000;

function isStrictLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Validates any OAuth metadata/authorization/token/registration URL against SSRF:
 * - Enforces HTTPS (blocks plain HTTP unless `allowInsecureLocalhost` AND strict loopback).
 * - Blocks link-local / cloud metadata / RFC1918 private IPs (e.g. 169.254.169.254, 10.x, 192.168.x).
 */
export function validateOAuthEndpointUrl(
  rawUrl: string,
  serverId: string,
  allowInsecureLocalhost = false,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpError({
      code: "ssrf_blocked",
      serverId,
      message: `Invalid OAuth URL for server '${serverId}'`,
    });
  }

  const loopback = isStrictLoopback(parsed.hostname);
  if (parsed.protocol === "https:") {
    if (isLoopbackOrPrivateHostname(parsed.hostname) && !(allowInsecureLocalhost && loopback)) {
      throw new McpError({
        code: "ssrf_blocked",
        serverId,
        message: `Blocked private/internal OAuth host '${parsed.hostname}'`,
      });
    }
    return parsed;
  }

  if (parsed.protocol === "http:" && allowInsecureLocalhost && loopback) {
    return parsed;
  }

  throw new McpError({
    code: "ssrf_blocked",
    serverId,
    message: `OAuth endpoint must use HTTPS (blocked '${parsed.protocol}//${parsed.hostname}')`,
  });
}

/**
 * RFC 8707 Resource Indicator check: ensures the Protected Resource Metadata `resource`
 * matches the target MCP server's origin (and path prefix) to prevent token phishing.
 */
export function validateProtectedResourceMatch(
  metadataResource: string,
  targetServerUrl: string,
  serverId: string,
): void {
  let metaUrl: URL;
  let targetUrl: URL;
  try {
    metaUrl = new URL(metadataResource);
    targetUrl = new URL(targetServerUrl);
  } catch {
    throw new McpError({
      code: "auth_failed",
      serverId,
      message: "Invalid resource URL in OAuth protected resource metadata",
    });
  }

  if (metaUrl.origin !== targetUrl.origin) {
    throw new McpError({
      code: "ssrf_blocked",
      serverId,
      message: `OAuth resource origin mismatch: metadata '${metaUrl.origin}' !== server '${targetUrl.origin}'`,
    });
  }

  const metaPath = metaUrl.pathname.replace(/\/+$/, "");
  const targetPath = targetUrl.pathname.replace(/\/+$/, "");
  if (metaPath && !targetPath.startsWith(metaPath)) {
    throw new McpError({
      code: "ssrf_blocked",
      serverId,
      message: `OAuth resource path mismatch: metadata '${metaPath}' does not cover '${targetPath}'`,
    });
  }
}

/**
 * Extracts `resource_metadata="..."` from an HTTP `WWW-Authenticate` header (RFC 9728).
 */
export function parseWwwAuthenticateResourceMetadata(header: string | null): string | null {
  if (!header) return null;
  const match = /\bresource_metadata\s*=\s*"([^"]+)"/i.exec(header);
  return match?.[1] ?? null;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function generatePkceChallenge(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const randomBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(randomBytes);
  const codeVerifier = base64UrlEncode(randomBytes);
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

function generateStateNonce(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function fetchJsonSafe<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit | undefined,
  serverId: string,
): Promise<T> {
  const res = await fetchImpl(url, init);
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      // Ignore cancel errors.
    }
    throw new McpError({
      code: "auth_failed",
      serverId,
      message: `OAuth HTTP request failed with status ${res.status}`,
      retryable: false,
    });
  }
  try {
    return (await res.json()) as T;
  } catch (err) {
    throw new McpError({
      code: "auth_failed",
      serverId,
      message: "OAuth endpoint returned invalid JSON",
      cause: err,
    });
  }
}

/** Simple in-memory serialized token store for tests or ephemeral hosts. */
export class InMemoryMcpTokenStore implements McpTokenStore {
  private readonly records = new Map<string, McpTokenRecord>();
  private readonly locks = new Map<string, Promise<void>>();

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    this.locks.set(key, prev.then(() => gate));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async read(accountKey: string): Promise<McpTokenRecord | null> {
    const rec = this.records.get(accountKey);
    return rec ? { ...rec } : null;
  }

  async modify(
    accountKey: string,
    updater: (current: McpTokenRecord | null) => Promise<McpTokenRecord | null>,
  ): Promise<McpTokenRecord | null> {
    return this.withLock(accountKey, async () => {
      const current = this.records.get(accountKey) ?? null;
      const next = await updater(current ? { ...current } : null);
      if (next === null) {
        this.records.delete(accountKey);
      } else {
        this.records.set(accountKey, { ...next });
      }
      return next ? { ...next } : null;
    });
  }

  async delete(accountKey: string): Promise<void> {
    await this.withLock(accountKey, async () => {
      this.records.delete(accountKey);
    });
  }
}

export interface McpOAuthCoordinatorOptions {
  store: McpTokenStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Coordinates MCP OAuth 2.1 discovery, PKCE login, single-flight token refresh,
 * stale-token comparison, and bounded 401 retry across concurrent MCP requests.
 */
export class McpOAuthCoordinator {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly inflightRefresh = new Map<string, Promise<McpTokenRecord>>();

  constructor(private readonly options: McpOAuthCoordinatorOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
  }

  accountKeyFor(cfg: McpOAuthClientConfig): string {
    return cfg.accountKey ?? `mcp:${cfg.serverId}`;
  }

  /**
   * Discovers Protected Resource Metadata (RFC 9728) and Authorization Server Metadata (RFC 8414)
   * with strict HTTPS, SSRF, and RFC 8707 resource validation.
   */
  async discoverMetadata(
    cfg: McpOAuthClientConfig,
    wwwAuthenticateHeader?: string | null,
  ): Promise<{
    resourceMetadata: McpProtectedResourceMetadata;
    authServerMetadata: McpAuthorizationServerMetadata;
  }> {
    const allowLocal = Boolean(cfg.allowInsecureLocalhost);
    const serverUrl = validateOAuthEndpointUrl(cfg.serverUrl, cfg.serverId, allowLocal);

    const headerMetaUrl = parseWwwAuthenticateResourceMetadata(wwwAuthenticateHeader ?? null);
    const prmUrl = headerMetaUrl
      ? validateOAuthEndpointUrl(headerMetaUrl, cfg.serverId, allowLocal)
      : new URL("/.well-known/oauth-protected-resource", serverUrl.origin);

    const resourceMetadata = await fetchJsonSafe<McpProtectedResourceMetadata>(
      this.fetchImpl,
      prmUrl.toString(),
      { method: "GET", headers: { accept: "application/json" } },
      cfg.serverId,
    );

    if (
      !resourceMetadata ||
      typeof resourceMetadata.resource !== "string" ||
      !Array.isArray(resourceMetadata.authorization_servers) ||
      resourceMetadata.authorization_servers.length === 0
    ) {
      throw new McpError({
        code: "auth_failed",
        serverId: cfg.serverId,
        message: "Invalid OAuth protected resource metadata",
      });
    }

    validateProtectedResourceMatch(resourceMetadata.resource, cfg.serverUrl, cfg.serverId);

    const issuerUrl = validateOAuthEndpointUrl(
      resourceMetadata.authorization_servers[0]!,
      cfg.serverId,
      allowLocal,
    );
    const issuerPath = issuerUrl.pathname.replace(/\/+$/u, "");
    const asMetaUrl = new URL(`/.well-known/oauth-authorization-server${issuerPath}`, issuerUrl.origin);
    const authServerMetadata = await fetchJsonSafe<McpAuthorizationServerMetadata>(
      this.fetchImpl,
      asMetaUrl.toString(),
      { method: "GET", headers: { accept: "application/json" } },
      cfg.serverId,
    );

    if (
      !authServerMetadata?.authorization_endpoint ||
      !authServerMetadata?.token_endpoint ||
      authServerMetadata.issuer?.replace(/\/+$/u, "") !== issuerUrl.href.replace(/\/+$/u, "")
    ) {
      throw new McpError({
        code: "auth_failed",
        serverId: cfg.serverId,
        message: "Incomplete OAuth authorization server metadata",
      });
    }

    validateOAuthEndpointUrl(authServerMetadata.authorization_endpoint, cfg.serverId, allowLocal);
    validateOAuthEndpointUrl(authServerMetadata.token_endpoint, cfg.serverId, allowLocal);
    if (authServerMetadata.registration_endpoint) {
      validateOAuthEndpointUrl(authServerMetadata.registration_endpoint, cfg.serverId, allowLocal);
    }

    return { resourceMetadata, authServerMetadata };
  }

  /**
   * Executes interactive OAuth 2.1 + PKCE S256 login (with optional RFC 7591 DCR)
   * and persists the resulting token in `McpTokenStore`.
   */
  async login(
    cfg: McpOAuthClientConfig,
    driver: McpAuthInteractionDriver,
    opts: { wwwAuthenticateHeader?: string | null; signal?: AbortSignal } = {},
  ): Promise<McpTokenRecord> {
    const { resourceMetadata, authServerMetadata } = await this.discoverMetadata(
      cfg,
      opts.wwwAuthenticateHeader,
    );

    let clientId = cfg.clientId;
    let clientSecret = cfg.clientSecret;

    if (!clientId && cfg.clientMetadataDocument && authServerMetadata.client_id_metadata_document_supported === true) {
      const doc = cfg.clientMetadataDocument;
      const identifier = validateOAuthEndpointUrl(doc.url, cfg.serverId);
      if (cfg.clientSecret || identifier.pathname === "/" || identifier.username || identifier.password || identifier.hash ||
          identifier.search || identifier.port || identifier.href !== doc.url ||
          !doc.redirectUris.includes(driver.redirectUri)) {
        throw new McpError({ code: "auth_failed", serverId: cfg.serverId,
          message: "The client metadata document or its registered redirect URI is invalid." });
      }
      clientId = doc.url;
      clientSecret = undefined; // CIMD identifies a public client; do not attach a static credential.
    }
    if (!clientId) {
      if (cfg.allowDynamicRegistration === false || !authServerMetadata.registration_endpoint) {
        throw new McpError({
          code: "auth_failed",
          serverId: cfg.serverId,
          message: "No compatible OAuth client identifier is configured for this service.",
        });
      }
      const dcr = await fetchJsonSafe<{ client_id?: string; client_secret?: string }>(
        this.fetchImpl,
        authServerMetadata.registration_endpoint,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            client_name: `Duya MCP (${cfg.serverId})`,
            redirect_uris: [driver.redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          signal: opts.signal,
        },
        cfg.serverId,
      );
      if (!dcr.client_id) {
        throw new McpError({
          code: "auth_failed",
          serverId: cfg.serverId,
          message: "Dynamic Client Registration did not return a client_id",
        });
      }
      clientId = dcr.client_id;
      clientSecret = dcr.client_secret;
    }

    const { codeVerifier, codeChallenge } = await generatePkceChallenge();
    const state = generateStateNonce();

    const authUrl = new URL(authServerMetadata.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", driver.redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("resource", resourceMetadata.resource);
    const scopes = cfg.scopes ?? resourceMetadata.scopes_supported;
    if (scopes && scopes.length > 0) {
      authUrl.searchParams.set("scope", scopes.join(" "));
    }

    const callback = await driver.authorize(
      {
        serverId: cfg.serverId,
        authorizationUrl: authUrl.toString(),
        issuer: authServerMetadata.issuer,
        state,
        redirectUri: driver.redirectUri,
      },
      opts.signal,
    );

    if (callback.state !== state) {
      throw new McpError({
        code: "auth_failed",
        serverId: cfg.serverId,
        message: "OAuth callback state mismatch",
      });
    }

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.code,
      redirect_uri: driver.redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier,
      resource: resourceMetadata.resource,
    });
    if (clientSecret) {
      form.set("client_secret", clientSecret);
    }

    const tokenResp = await fetchJsonSafe<{
      access_token?: string;
      token_type?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    }>(
      this.fetchImpl,
      authServerMetadata.token_endpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
        signal: opts.signal,
      },
      cfg.serverId,
    );

    if (!tokenResp.access_token) {
      throw new McpError({
        code: "auth_failed",
        serverId: cfg.serverId,
        message: "OAuth token exchange did not return access_token",
      });
    }

    const record: McpTokenRecord = {
      accessToken: tokenResp.access_token,
      tokenType: tokenResp.token_type ?? "Bearer",
      ...(tokenResp.refresh_token ? { refreshToken: tokenResp.refresh_token } : {}),
      ...(typeof tokenResp.expires_in === "number"
        ? { expiresAtMs: this.now() + tokenResp.expires_in * 1000 }
        : {}),
      ...(tokenResp.scope ? { scope: tokenResp.scope } : {}),
      clientId,
      tokenEndpoint: authServerMetadata.token_endpoint,
    };

    const key = this.accountKeyFor(cfg);
    await this.options.store.modify(key, async () => record);
    return record;
  }

  /**
   * Resolves a valid access token with single-flight proactive refresh and stale-token reuse.
   */
  async resolveAccessToken(
    cfg: McpOAuthClientConfig,
    opts: { forceRefresh?: boolean; rejectedToken?: string; signal?: AbortSignal } = {},
  ): Promise<string> {
    const key = this.accountKeyFor(cfg);
    // Callers arriving after a durable rotation marker should join the
    // active flight, not mistake the intentionally hidden old token for logout.
    if (this.inflightRefresh.has(key)) {
      return (await this.waitForRefresh(cfg, key, opts.rejectedToken, opts.signal)).accessToken;
    }
    const current = await this.options.store.read(key);
    if (this.inflightRefresh.has(key)) {
      return (await this.waitForRefresh(cfg, key, opts.rejectedToken, opts.signal)).accessToken;
    }
    if (!current) {
      throw new McpError({
        code: "auth_required",
        serverId: cfg.serverId,
        message: `MCP server '${cfg.serverId}' requires OAuth login`,
      });
    }

    const isFresh =
      !opts.forceRefresh &&
      current.accessToken !== opts.rejectedToken &&
      (!current.expiresAtMs || current.expiresAtMs - this.now() > REFRESH_WINDOW_MS);

    if (isFresh) {
      return current.accessToken;
    }

    // If a forced refresh was requested but another caller already rotated the token, reuse it!
    if (opts.forceRefresh && opts.rejectedToken && current.accessToken !== opts.rejectedToken) {
      return current.accessToken;
    }

    const refreshed = await this.waitForRefresh(cfg, key, opts.rejectedToken, opts.signal);
    return refreshed.accessToken;
  }

  async logout(cfg: McpOAuthClientConfig): Promise<void> {
    await this.options.store.delete(this.accountKeyFor(cfg));
  }

  private async waitForRefresh(
    cfg: McpOAuthClientConfig,
    key: string,
    rejectedToken: string | undefined,
    signal?: AbortSignal,
  ): Promise<McpTokenRecord> {
    let flight = this.inflightRefresh.get(key);
    if (!flight) {
      flight = this.performLockedRefresh(cfg, key, rejectedToken).finally(() => {
        if (this.inflightRefresh.get(key) === flight) {
          this.inflightRefresh.delete(key);
        }
      });
      this.inflightRefresh.set(key, flight);
    }

    if (!signal) return flight;
    if (signal.aborted) {
      throw new McpError({
        code: "cancelled",
        serverId: cfg.serverId,
        message: "OAuth token refresh wait cancelled",
      });
    }

    return new Promise<McpTokenRecord>((resolve, reject) => {
      const onAbort = () => {
        reject(
          new McpError({
            code: "cancelled",
            serverId: cfg.serverId,
            message: "OAuth token refresh wait cancelled",
          }),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      flight!.then(
        (rec) => {
          signal.removeEventListener("abort", onAbort);
          resolve(rec);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async performLockedRefresh(
    cfg: McpOAuthClientConfig,
    key: string,
    rejectedToken: string | undefined,
  ): Promise<McpTokenRecord> {
    let result: McpTokenRecord | null = null;
    await this.options.store.modify(key, async (latest) => {
      if (!latest) {
        throw new McpError({
          code: "auth_required",
          serverId: cfg.serverId,
          message: `MCP server '${cfg.serverId}' credentials were removed`,
        });
      }

      // Locked recheck: if another process/flight already rotated past the rejected/expiring token, reuse it.
      const stillNeedsRefresh =
        (rejectedToken !== undefined && latest.accessToken === rejectedToken) ||
        (latest.expiresAtMs !== undefined && latest.expiresAtMs - this.now() <= REFRESH_WINDOW_MS);

      if (!stillNeedsRefresh) {
        result = latest;
        return latest;
      }

      if (!latest.refreshToken || !latest.tokenEndpoint) {
        throw new McpError({
          code: "auth_required",
          serverId: cfg.serverId,
          message: `MCP server '${cfg.serverId}' token expired and has no refresh token`,
        });
      }

      validateOAuthEndpointUrl(
        latest.tokenEndpoint,
        cfg.serverId,
        Boolean(cfg.allowInsecureLocalhost),
      );

      await this.options.store.prepareRefresh?.(key);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), REFRESH_DEADLINE_MS);
      timer.unref?.();

      try {
        const form = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: latest.refreshToken,
          ...(latest.clientId ? { client_id: latest.clientId } : {}),
        });
        if (cfg.clientSecret) {
          form.set("client_secret", cfg.clientSecret);
        }

        const tokenResp = await fetchJsonSafe<{
          access_token?: string;
          token_type?: string;
          refresh_token?: string;
          expires_in?: number;
          scope?: string;
        }>(
          this.fetchImpl,
          latest.tokenEndpoint,
          {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "application/json",
            },
            body: form.toString(),
            signal: ac.signal,
          },
          cfg.serverId,
        );

        if (!tokenResp.access_token) {
          throw new McpError({
            code: "auth_failed",
            serverId: cfg.serverId,
            message: "OAuth refresh response missing access_token",
          });
        }

        const updated: McpTokenRecord = {
          ...latest,
          accessToken: tokenResp.access_token,
          tokenType: tokenResp.token_type ?? latest.tokenType ?? "Bearer",
          refreshToken: tokenResp.refresh_token ?? latest.refreshToken,
          ...(typeof tokenResp.expires_in === "number"
            ? { expiresAtMs: this.now() + tokenResp.expires_in * 1000 }
            : {}),
          ...(tokenResp.scope ? { scope: tokenResp.scope } : {}),
        };
        result = updated;
        return updated;
      } finally {
        clearTimeout(timer);
      }
    });

    if (!result) {
      throw new McpError({
        code: "auth_failed",
        serverId: cfg.serverId,
        message: "OAuth refresh did not produce a token",
      });
    }
    return result;
  }
}
