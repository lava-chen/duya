/**
 * oauth-service.ts — Host-owned third-party OAuth login, model injection, and token refresh.
 *
 * Powers both Desktop and TUI from a single implementation so neither renderer
 * nor terminal ever touches raw OAuth tokens or secrets.json directly.
 *
 * Supported providers:
 * - `openai-codex`: OpenAI ChatGPT Plus/Pro OAuth (PKCE browser callback + manual paste
 *   fallback + device code flow). Extracts `chatgpt_account_id` from the JWT claim and
 *   injects Codex ChatGPT models into `[providers.openai-codex]`.
 * - `openrouter`: OpenRouter PKCE OAuth (ephemeral loopback callback + manual paste
 *   fallback). Exchanges the authorization code for a permanent OpenRouter API key and
 *   injects `[providers.openrouter]`.
 */

import * as http from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { BUILTIN_CATALOG } from '@duya/ai';
import type {
  HostProviderOAuthLogoutResult,
  HostProviderOAuthMethod,
  HostProviderOAuthProviderId,
  HostProviderOAuthSessionStatus,
  HostProviderOAuthStartInput,
  HostProviderOAuthSubmitInput,
} from '@duya/agent-protocol/provider-catalog';
import {
  dropProviderSecret,
  providerFilePaths,
  providerSecretPath,
  readProviderSnapshot,
  writeProviderTables,
  type ProviderEntryTable,
  type ProviderFiles,
} from './provider-files.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_AUTH_BASE = 'https://auth.openai.com';
const CODEX_AUTHORIZE_URL = `${CODEX_AUTH_BASE}/oauth/authorize`;
const CODEX_TOKEN_URL = `${CODEX_AUTH_BASE}/oauth/token`;
const CODEX_CALLBACK_PORT = 1455;
const CODEX_CALLBACK_PATH = '/auth/callback';
const CODEX_REDIRECT_URI = `http://localhost:${CODEX_CALLBACK_PORT}${CODEX_CALLBACK_PATH}`;
const CODEX_DEVICE_USERCODE_URL = `${CODEX_AUTH_BASE}/api/accounts/deviceauth/usercode`;
const CODEX_DEVICE_TOKEN_URL = `${CODEX_AUTH_BASE}/api/accounts/deviceauth/token`;
const CODEX_DEVICE_VERIFY_URI = `${CODEX_AUTH_BASE}/codex/device`;
const CODEX_DEVICE_REDIRECT_URI = `${CODEX_AUTH_BASE}/deviceauth/callback`;
const CODEX_SCOPE = 'openid profile email offline_access';
const CODEX_JWT_CLAIM = 'https://api.openai.com/auth';
const CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';

const OPENROUTER_AUTHORIZE_URL = 'https://openrouter.ai/auth';
const OPENROUTER_TOKEN_URL = 'https://openrouter.ai/api/v1/auth/keys';

const SESSION_TIMEOUT_MS = 5 * 60 * 1000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const DONE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>授权完成 — Duya</title>
<style>
body{margin:0;height:100vh;display:grid;place-items:center;background:#0f1115;color:#f3f4f6;
font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.card{text-align:center;padding:28px 36px;border-radius:14px;background:#181b22;border:1px solid #2b303b}
h1{font-size:18px;font-weight:600;margin:0 0 8px}
p{margin:0;color:#9ca3af;font-size:13px}
</style></head>
<body><div class="card"><h1>授权完成</h1><p>可以关闭此页面，回到 Duya 继续使用。</p></div></body></html>`;

const ERROR_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>授权失败 — Duya</title>
<style>
body{margin:0;height:100vh;display:grid;place-items:center;background:#0f1115;color:#f3f4f6;
font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.card{text-align:center;padding:28px 36px;border-radius:14px;background:#181b22;border:1px solid #4c1d24}
h1{font-size:18px;font-weight:600;margin:0 0 8px;color:#fca5a5}
p{margin:0;color:#9ca3af;font-size:13px}
</style></head>
<body><div class="card"><h1>授权未完成</h1><p>请返回 Duya 查看详情或重新登录。</p></div></body></html>`;

// ---------------------------------------------------------------------------
// Secret path helpers
// ---------------------------------------------------------------------------

export function providerOAuthRefreshPath(providerId: string): string {
  return `providers.${providerId}.oauthRefreshToken`;
}

export function providerOAuthExpiresPath(providerId: string): string {
  return `providers.${providerId}.oauthExpiresAt`;
}

export function providerOAuthAccountIdPath(providerId: string): string {
  return `providers.${providerId}.oauthAccountId`;
}

// ---------------------------------------------------------------------------
// Pure PKCE, URL & JWT helpers
// ---------------------------------------------------------------------------

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function parseOAuthAuthorizationInput(input: string): { code?: string | undefined; state?: string | undefined } {
  const value = input.trim();
  if (!value) return {};
  try {
    const url = new URL(value);
    return {
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
    };
  } catch {
    // not a URL
  }
  if (value.includes('#')) {
    const [code, state] = value.split('#', 2);
    return { code, state };
  }
  if (value.includes('code=')) {
    const params = new URLSearchParams(value);
    return {
      code: params.get('code') ?? undefined,
      state: params.get('state') ?? undefined,
    };
  }
  return { code: value };
}

export function extractChatGptAccountIdFromJwt(accessToken: string): string | null {
  try {
    const parts = accessToken.split('.');
    if (parts.length !== 3) return null;
    const payloadPart = parts[1];
    if (!payloadPart) return null;
    const normalized = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    const claim = parsed[CODEX_JWT_CLAIM];
    if (!claim || typeof claim !== 'object') return null;
    const accountId = (claim as Record<string, unknown>).chatgpt_account_id;
    return typeof accountId === 'string' && accountId.length > 0 ? accountId : null;
  } catch {
    return null;
  }
}

function defaultOpenBrowser(url: string): void {
  const platform = process.platform;
  const [cmd, args] =
    platform === 'darwin'
      ? ['open', [url]]
      : platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {
    // Ignore launcher failures — the authorize URL is always returned to the UI/TUI.
  }
}

// ---------------------------------------------------------------------------
// Token exchange & refresh
// ---------------------------------------------------------------------------

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface CodexTokenPayload {
  access: string;
  refresh: string;
  expires: number;
  accountId: string;
}

async function readCodexTokenResponse(
  response: Response,
  operation: 'exchange' | 'refresh',
): Promise<CodexTokenPayload> {
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(
      `OpenAI Codex token ${operation} failed (HTTP ${response.status}): ${text || response.statusText}`,
    );
  }
  const json = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  } | null;
  if (!json?.access_token || !json.refresh_token || typeof json.expires_in !== 'number') {
    throw new Error(`OpenAI Codex token ${operation} response missing required fields`);
  }
  const accountId = extractChatGptAccountIdFromJwt(json.access_token);
  if (!accountId) {
    throw new Error('Failed to extract chatgpt_account_id from OpenAI Codex access token');
  }
  return {
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    accountId,
  };
}

async function exchangeCodexCode(
  code: string,
  verifier: string,
  redirectUri: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<CodexTokenPayload> {
  const response = await fetchImpl(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CODEX_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }),
    ...(signal ? { signal } : {}),
  });
  return readCodexTokenResponse(response, 'exchange');
}

async function refreshCodexToken(
  refreshToken: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<CodexTokenPayload> {
  const response = await fetchImpl(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CODEX_CLIENT_ID,
    }),
    ...(signal ? { signal } : {}),
  });
  return readCodexTokenResponse(response, 'refresh');
}

async function exchangeOpenRouterCode(
  code: string,
  verifier: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetchImpl(OPENROUTER_TOKEN_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({
      code,
      code_verifier: verifier,
      code_challenge_method: 'S256',
    }),
    ...(signal ? { signal } : {}),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const detail =
      typeof body.error_description === 'string'
        ? body.error_description
        : typeof body.message === 'string'
          ? body.message
          : typeof body.error === 'string'
            ? body.error
            : response.statusText;
    throw new Error(`OpenRouter OAuth key exchange failed (HTTP ${response.status}): ${detail}`);
  }
  if (typeof body.key !== 'string' || body.key.length === 0) {
    throw new Error('OpenRouter OAuth response did not include an API key');
  }
  return body.key;
}

// ---------------------------------------------------------------------------
// Persistence / model injection
// ---------------------------------------------------------------------------

async function persistInjectedCodexProvider(
  files: ProviderFiles,
  tokens: CodexTokenPayload,
  setAsDefault: boolean,
): Promise<{ providerId: string; models: string[] }> {
  const snapshot = await readProviderSnapshot(files);
  const preset = BUILTIN_CATALOG.get('openai-codex');
  const providerId = 'openai-codex';
  const defaultModels = (preset?.defaultModels ?? []).map((m) => m.modelId);
  const existing = snapshot.providers[providerId];
  const existingOptions =
    existing && typeof existing.options === 'object' && existing.options !== null
      ? (existing.options as Record<string, unknown>)
      : {};
  const existingModels = Array.isArray(existingOptions.enabled_models)
    ? existingOptions.enabled_models.filter((m): m is string => typeof m === 'string' && m.length > 0)
    : [];
  const mergedModels = [...new Set([...defaultModels, ...existingModels])];
  const defaultModel =
    typeof existingOptions.defaultModel === 'string' && mergedModels.includes(existingOptions.defaultModel)
      ? existingOptions.defaultModel
      : mergedModels[0] ?? 'gpt-6.1-sol';

  const nextRow: ProviderEntryTable = {
    ...(existing ?? {}),
    name: preset?.name ?? 'OpenAI Codex (ChatGPT)',
    providerType: 'openai-codex',
    baseUrl: CODEX_BASE_URL,
    options: {
      ...existingOptions,
      authMode: 'oauth',
      oauthProviderId: 'openai-codex',
      oauthAccountId: tokens.accountId,
      defaultModel,
      enabled_models: mergedModels,
    },
  };

  const nextProviders = { ...snapshot.providers, [providerId]: nextRow };
  const nextSecrets = {
    ...snapshot.secrets,
    [providerSecretPath(providerId)]: tokens.access,
    [providerOAuthRefreshPath(providerId)]: tokens.refresh,
    [providerOAuthExpiresPath(providerId)]: String(tokens.expires),
    [providerOAuthAccountIdPath(providerId)]: tokens.accountId,
  };

  const shouldSetDefault = setAsDefault || !snapshot.model.provider;
  const nextModel = shouldSetDefault
    ? { ...snapshot.model, provider: providerId, default: defaultModel }
    : snapshot.model;

  await writeProviderTables(
    files,
    {
      providers: nextProviders,
      ...(shouldSetDefault ? { model: nextModel } : {}),
    },
    nextSecrets,
  );

  return { providerId, models: mergedModels };
}

async function persistInjectedOpenRouterProvider(
  files: ProviderFiles,
  apiKey: string,
  setAsDefault: boolean,
): Promise<{ providerId: string; models: string[] }> {
  const snapshot = await readProviderSnapshot(files);
  const preset = BUILTIN_CATALOG.get('openrouter');
  const providerId = 'openrouter';
  const defaultModels = (preset?.defaultModels ?? []).map((m) => m.modelId);
  const existing = snapshot.providers[providerId];
  const existingOptions =
    existing && typeof existing.options === 'object' && existing.options !== null
      ? (existing.options as Record<string, unknown>)
      : {};
  const existingModels = Array.isArray(existingOptions.enabled_models)
    ? existingOptions.enabled_models.filter((m): m is string => typeof m === 'string' && m.length > 0)
    : [];
  const mergedModels = [...new Set([...existingModels, ...defaultModels])];
  const defaultModel =
    typeof existingOptions.defaultModel === 'string' && mergedModels.includes(existingOptions.defaultModel)
      ? existingOptions.defaultModel
      : mergedModels[0] ?? 'anthropic/claude-sonnet-5';

  const nextRow: ProviderEntryTable = {
    ...(existing ?? {}),
    name: typeof existing?.name === 'string' && existing.name ? existing.name : (preset?.name ?? 'OpenRouter'),
    providerType: 'openrouter',
    baseUrl:
      typeof existing?.baseUrl === 'string' && existing.baseUrl
        ? existing.baseUrl
        : (preset?.baseUrl ?? 'https://openrouter.ai/api/v1'),
    options: {
      ...existingOptions,
      authMode: 'oauth',
      oauthProviderId: 'openrouter',
      defaultModel,
      enabled_models: mergedModels,
    },
  };

  const nextProviders = { ...snapshot.providers, [providerId]: nextRow };
  const nextSecrets = {
    ...snapshot.secrets,
    [providerSecretPath(providerId)]: apiKey,
  };

  const shouldSetDefault = setAsDefault || !snapshot.model.provider;
  const nextModel = shouldSetDefault
    ? { ...snapshot.model, provider: providerId, default: defaultModel }
    : snapshot.model;

  await writeProviderTables(
    files,
    {
      providers: nextProviders,
      ...(shouldSetDefault ? { model: nextModel } : {}),
    },
    nextSecrets,
  );

  return { providerId, models: mergedModels };
}

/**
 * Refresh a stored Codex OAuth access token when expired or expiring within 5 minutes.
 * Returns updated `{ accessToken, accountId }` or `null` if the provider is not Codex OAuth.
 */
export async function refreshCodexOAuthIfNeeded(
  root: string,
  providerId: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<{ accessToken: string; accountId?: string } | null> {
  const files = providerFilePaths(root);
  const snapshot = await readProviderSnapshot(files);
  const access = snapshot.secrets[providerSecretPath(providerId)];
  const refresh = snapshot.secrets[providerOAuthRefreshPath(providerId)];
  const expiresRaw = snapshot.secrets[providerOAuthExpiresPath(providerId)];
  const storedAccountId = snapshot.secrets[providerOAuthAccountIdPath(providerId)];

  if (typeof access !== 'string' || !access) return null;
  const accountId =
    typeof storedAccountId === 'string' && storedAccountId
      ? storedAccountId
      : extractChatGptAccountIdFromJwt(access) ?? undefined;

  const expiresAt = typeof expiresRaw === 'string' ? Number(expiresRaw) : Number.NaN;
  const needsRefresh =
    typeof refresh === 'string' &&
    refresh.length > 0 &&
    Number.isFinite(expiresAt) &&
    Date.now() + TOKEN_REFRESH_MARGIN_MS >= expiresAt;

  if (!needsRefresh) {
    return accountId ? { accessToken: access, accountId } : { accessToken: access };
  }

  const refreshed = await refreshCodexToken(refresh, fetchImpl);
  const nextSecrets = {
    ...snapshot.secrets,
    [providerSecretPath(providerId)]: refreshed.access,
    [providerOAuthRefreshPath(providerId)]: refreshed.refresh,
    [providerOAuthExpiresPath(providerId)]: String(refreshed.expires),
    [providerOAuthAccountIdPath(providerId)]: refreshed.accountId,
  };
  await writeProviderTables(files, {}, nextSecrets);

  return { accessToken: refreshed.access, accountId: refreshed.accountId };
}

// ---------------------------------------------------------------------------
// Loopback HTTP callback helper
// ---------------------------------------------------------------------------

interface CallbackHandle {
  readonly redirectUri: string;
  close(): void;
}

function startLoopbackCallback(options: {
  host: string;
  port: number;
  path: string;
  redirectHost?: string;
  expectedState?: string;
  onCode: (code: string) => Promise<void>;
}): Promise<CallbackHandle> {
  return new Promise((resolve, reject) => {
    let handled = false;
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://localhost');
      if (reqUrl.pathname !== options.path) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      if (handled) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(DONE_HTML);
        return;
      }

      const errorParam = reqUrl.searchParams.get('error');
      const code = reqUrl.searchParams.get('code');
      const state = reqUrl.searchParams.get('state');

      if (errorParam || !code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(ERROR_HTML);
        return;
      }
      if (options.expectedState && state !== options.expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(ERROR_HTML);
        return;
      }

      handled = true;
      void options
        .onCode(code)
        .then(() => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(DONE_HTML);
        })
        .catch(() => {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(ERROR_HTML);
        })
        .finally(() => {
          setTimeout(() => server.close(), 250).unref();
        });
    });

    server.once('error', (err) => reject(err));
    server.listen(options.port, options.host, () => {
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : options.port;
      const host = options.redirectHost ?? options.host;
      resolve({
        redirectUri: `http://${host}:${boundPort}${options.path}`,
        close: () => {
          try {
            server.close();
          } catch {
            // ignore
          }
        },
      });
    });
  });
}

// ---------------------------------------------------------------------------
// OAuth Session Manager
// ---------------------------------------------------------------------------

interface InternalOAuthSession {
  status: HostProviderOAuthSessionStatus;
  abortController: AbortController;
  verifier?: string | undefined;
  state?: string | undefined;
  redirectUri?: string | undefined;
  setAsDefault: boolean;
  callback?: CallbackHandle | undefined;
  timeout?: ReturnType<typeof setTimeout> | undefined;
  completeWithCode?: ((code: string) => Promise<void>) | undefined;
}

export interface ProviderOAuthManagerOptions {
  readonly files: ProviderFiles;
  readonly serialize: <T>(task: () => Promise<T>) => Promise<T>;
  readonly fetchImpl?: FetchLike | undefined;
  readonly openBrowserImpl?: ((url: string) => void) | undefined;
  readonly callbackHost?: string | undefined;
}

export interface ProviderOAuthManager {
  start(input: HostProviderOAuthStartInput): Promise<HostProviderOAuthSessionStatus>;
  getStatus(sessionId: string): HostProviderOAuthSessionStatus | undefined;
  submitInput(input: HostProviderOAuthSubmitInput): Promise<HostProviderOAuthSessionStatus>;
  cancel(sessionId: string): HostProviderOAuthSessionStatus | undefined;
  logout(providerId: string): Promise<HostProviderOAuthLogoutResult>;
}

export function createProviderOAuthManager(
  options: ProviderOAuthManagerOptions,
): ProviderOAuthManager {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const openBrowserImpl = options.openBrowserImpl ?? defaultOpenBrowser;
  const callbackHost = options.callbackHost ?? '127.0.0.1';
  const sessions = new Map<string, InternalOAuthSession>();

  const cleanupSession = (session: InternalOAuthSession) => {
    if (session.timeout) {
      clearTimeout(session.timeout);
      session.timeout = undefined;
    }
    session.callback?.close();
    session.callback = undefined;
  };

  const failSession = (session: InternalOAuthSession, error: unknown) => {
    if (session.status.state !== 'pending') return;
    cleanupSession(session);
    session.status = {
      ...session.status,
      state: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  };

  const completeSession = (
    session: InternalOAuthSession,
    result: { providerId: string; models: string[]; accountId?: string },
  ) => {
    if (session.status.state !== 'pending') return;
    cleanupSession(session);
    session.status = {
      ...session.status,
      state: 'completed',
      providerId: result.providerId,
      injectedModels: result.models,
      ...(result.accountId ? { accountId: result.accountId } : {}),
      message: `已连接 ${result.providerId}，注入 ${result.models.length} 个模型`,
    };
  };

  return {
    async start(input: HostProviderOAuthStartInput): Promise<HostProviderOAuthSessionStatus> {
      const oauthProviderId: HostProviderOAuthProviderId = input.oauthProviderId;
      const method: HostProviderOAuthMethod = input.method ?? 'browser';
      const setAsDefault = input.setAsDefault ?? false;
      const shouldOpenBrowser = input.openBrowser ?? true;
      const sessionId = randomUUID();
      const abortController = new AbortController();

      const session: InternalOAuthSession = {
        status: {
          sessionId,
          oauthProviderId,
          method,
          state: 'pending',
        },
        abortController,
        setAsDefault,
      };
      sessions.set(sessionId, session);

      session.timeout = setTimeout(() => {
        if (session.status.state === 'pending') {
          abortController.abort();
          failSession(session, new Error('授权等待超时，请重新发起登录'));
        }
      }, SESSION_TIMEOUT_MS);
      session.timeout.unref?.();

      try {
        if (oauthProviderId === 'openai-codex' && method === 'device_code') {
          await startCodexDeviceFlow(session, options, fetchImpl, completeSession, failSession);
          return session.status;
        }

        if (oauthProviderId === 'openai-codex') {
          const { verifier, challenge } = createPkcePair();
          const state = randomBytes(16).toString('hex');
          session.verifier = verifier;
          session.state = state;
          session.redirectUri = CODEX_REDIRECT_URI;

          const completeWithCode = async (code: string) => {
            if (session.status.state !== 'pending') return;
            const tokens = await exchangeCodexCode(
              code,
              verifier,
              CODEX_REDIRECT_URI,
              fetchImpl,
              abortController.signal,
            );
            const persisted = await options.serialize(() =>
              persistInjectedCodexProvider(options.files, tokens, setAsDefault),
            );
            completeSession(session, {
              providerId: persisted.providerId,
              models: persisted.models,
              accountId: tokens.accountId,
            });
          };
          session.completeWithCode = completeWithCode;

          // Best-effort loopback listener on 127.0.0.1:1455; if busy, user can still paste callback URL.
          try {
            session.callback = await startLoopbackCallback({
              host: callbackHost,
              port: CODEX_CALLBACK_PORT,
              path: CODEX_CALLBACK_PATH,
              redirectHost: 'localhost',
              expectedState: state,
              onCode: (code) => completeWithCode(code).catch((err) => failSession(session, err)),
            });
          } catch {
            // Loopback unavailable — manual paste flow remains active.
          }

          const url = new URL(CODEX_AUTHORIZE_URL);
          url.searchParams.set('response_type', 'code');
          url.searchParams.set('client_id', CODEX_CLIENT_ID);
          url.searchParams.set('redirect_uri', CODEX_REDIRECT_URI);
          url.searchParams.set('scope', CODEX_SCOPE);
          url.searchParams.set('code_challenge', challenge);
          url.searchParams.set('code_challenge_method', 'S256');
          url.searchParams.set('state', state);
          url.searchParams.set('id_token_add_organizations', 'true');
          url.searchParams.set('codex_cli_simplified_flow', 'true');
          url.searchParams.set('originator', 'pi');

          session.status = {
            ...session.status,
            authorizeUrl: url.toString(),
            redirectUri: CODEX_REDIRECT_URI,
            message: '请在浏览器完成 ChatGPT 登录授权；若在远程环境，可粘贴最终跳转地址。',
          };
          if (shouldOpenBrowser) openBrowserImpl(url.toString());
          return session.status;
        }

        if (oauthProviderId === 'openrouter') {
          const { verifier, challenge } = createPkcePair();
          session.verifier = verifier;

          const completeWithCode = async (code: string) => {
            if (session.status.state !== 'pending') return;
            const apiKey = await exchangeOpenRouterCode(
              code,
              verifier,
              fetchImpl,
              abortController.signal,
            );
            const persisted = await options.serialize(() =>
              persistInjectedOpenRouterProvider(options.files, apiKey, setAsDefault),
            );
            completeSession(session, {
              providerId: persisted.providerId,
              models: persisted.models,
            });
          };
          session.completeWithCode = completeWithCode;

          const callback = await startLoopbackCallback({
            host: callbackHost,
            port: 0,
            path: `/oauth/callback/${randomUUID()}`,
            onCode: (code) => completeWithCode(code).catch((err) => failSession(session, err)),
          });
          session.callback = callback;
          session.redirectUri = callback.redirectUri;

          const url = new URL(OPENROUTER_AUTHORIZE_URL);
          url.searchParams.set('callback_url', callback.redirectUri);
          url.searchParams.set('code_challenge', challenge);
          url.searchParams.set('code_challenge_method', 'S256');

          session.status = {
            ...session.status,
            authorizeUrl: url.toString(),
            redirectUri: callback.redirectUri,
            message: '请在浏览器完成 OpenRouter 授权；完成后自动写入密钥与模型。',
          };
          if (shouldOpenBrowser) openBrowserImpl(url.toString());
          return session.status;
        }

        throw new Error(`Unsupported OAuth provider: ${String(oauthProviderId)}`);
      } catch (error) {
        failSession(session, error);
        return session.status;
      }
    },

    getStatus(sessionId: string): HostProviderOAuthSessionStatus | undefined {
      return sessions.get(sessionId)?.status;
    },

    async submitInput(
      input: HostProviderOAuthSubmitInput,
    ): Promise<HostProviderOAuthSessionStatus> {
      const session = sessions.get(input.sessionId);
      if (!session) {
        throw new Error(`OAuth session "${input.sessionId}" not found`);
      }
      if (session.status.state !== 'pending') {
        return session.status;
      }
      const parsed = parseOAuthAuthorizationInput(input.input);
      if (!parsed.code) {
        throw new Error('未能从输入中解析出授权码（code）');
      }
      if (session.state && parsed.state && parsed.state !== session.state) {
        throw new Error('OAuth state 校验不匹配，请重新登录');
      }
      if (!session.completeWithCode) {
        throw new Error('当前登录方式不支持手动提交授权码');
      }
      try {
        await session.completeWithCode(parsed.code);
      } catch (error) {
        failSession(session, error);
      }
      return session.status;
    },

    cancel(sessionId: string): HostProviderOAuthSessionStatus | undefined {
      const session = sessions.get(sessionId);
      if (!session) return undefined;
      if (session.status.state === 'pending') {
        session.abortController.abort();
        cleanupSession(session);
        session.status = {
          ...session.status,
          state: 'cancelled',
          message: '已取消登录',
        };
      }
      return session.status;
    },

    async logout(providerId: string): Promise<HostProviderOAuthLogoutResult> {
      await options.serialize(async () => {
        const snapshot = await readProviderSnapshot(options.files);
        const nextSecrets = { ...snapshot.secrets };
        dropProviderSecret(nextSecrets, providerId);
        delete nextSecrets[providerOAuthRefreshPath(providerId)];
        delete nextSecrets[providerOAuthExpiresPath(providerId)];
        delete nextSecrets[providerOAuthAccountIdPath(providerId)];
        await writeProviderTables(options.files, {}, nextSecrets);
      });
      return { ok: true, providerId };
    },
  };
}

// ---------------------------------------------------------------------------
// OpenAI Codex Device Code flow
// ---------------------------------------------------------------------------

async function startCodexDeviceFlow(
  session: InternalOAuthSession,
  options: ProviderOAuthManagerOptions,
  fetchImpl: FetchLike,
  completeSession: (
    session: InternalOAuthSession,
    result: { providerId: string; models: string[]; accountId?: string },
  ) => void,
  failSession: (session: InternalOAuthSession, error: unknown) => void,
): Promise<void> {
  const signal = session.abortController.signal;
  const startRes = await fetchImpl(CODEX_DEVICE_USERCODE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
    ...(signal ? { signal } : {}),
  });
  if (!startRes.ok) {
    const body = await startRes.text().catch(() => '');
    throw new Error(
      `OpenAI Codex 设备码请求失败 (HTTP ${startRes.status})${body ? `: ${body}` : ''}`,
    );
  }
  const data = (await startRes.json()) as {
    device_auth_id?: string;
    user_code?: string;
    interval?: number | string;
  } | null;
  const intervalSeconds =
    typeof data?.interval === 'string' ? Number(data.interval.trim()) : data?.interval ?? 5;
  if (!data?.device_auth_id || !data.user_code || !Number.isFinite(intervalSeconds)) {
    throw new Error('OpenAI Codex 设备码响应格式无效');
  }

  session.status = {
    ...session.status,
    userCode: data.user_code,
    verificationUri: CODEX_DEVICE_VERIFY_URI,
    authorizeUrl: CODEX_DEVICE_VERIFY_URI,
    message: `请访问 ${CODEX_DEVICE_VERIFY_URI} 并输入设备码 ${data.user_code}`,
  };

  // Poll in background until approved, cancelled, or timed out.
  void (async () => {
    let pollIntervalMs = Math.max(1000, intervalSeconds * 1000);
    while (!signal.aborted && session.status.state === 'pending') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollIntervalMs);
        timer.unref?.();
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      if (signal.aborted || session.status.state !== 'pending') return;

      try {
        const pollRes = await fetchImpl(CODEX_DEVICE_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            device_auth_id: data.device_auth_id,
            user_code: data.user_code,
          }),
          ...(signal ? { signal } : {}),
        });

        if (pollRes.ok) {
          const pollJson = (await pollRes.json()) as {
            authorization_code?: string;
            code_verifier?: string;
          } | null;
          if (!pollJson?.authorization_code || !pollJson.code_verifier) {
            failSession(session, new Error('OpenAI Codex 设备码返回缺少授权码'));
            return;
          }
          const tokens = await exchangeCodexCode(
            pollJson.authorization_code,
            pollJson.code_verifier,
            CODEX_DEVICE_REDIRECT_URI,
            fetchImpl,
            signal,
          );
          const persisted = await options.serialize(() =>
            persistInjectedCodexProvider(options.files, tokens, session.setAsDefault),
          );
          completeSession(session, {
            providerId: persisted.providerId,
            models: persisted.models,
            accountId: tokens.accountId,
          });
          return;
        }

        if (pollRes.status === 403 || pollRes.status === 404) {
          continue;
        }

        const bodyText = await pollRes.text().catch(() => '');
        let errorCode: unknown;
        try {
          const parsed = JSON.parse(bodyText) as { error?: string | { code?: string } } | null;
          errorCode = typeof parsed?.error === 'object' ? parsed.error?.code : parsed?.error;
        } catch {
          // ignore
        }
        if (errorCode === 'deviceauth_authorization_pending') continue;
        if (errorCode === 'slow_down') {
          pollIntervalMs += 2000;
          continue;
        }
        failSession(
          session,
          new Error(`OpenAI Codex 设备码授权失败 (HTTP ${pollRes.status}): ${bodyText}`),
        );
        return;
      } catch (error) {
        if (signal.aborted) return;
        failSession(session, error);
        return;
      }
    }
  })();
}
