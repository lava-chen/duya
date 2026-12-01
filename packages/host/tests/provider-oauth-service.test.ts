import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPkcePair,
  createProviderOAuthManager,
  extractChatGptAccountIdFromJwt,
  parseOAuthAuthorizationInput,
  providerFilePaths,
  providerOAuthAccountIdPath,
  providerOAuthExpiresPath,
  providerOAuthRefreshPath,
  providerSecretPath,
  readProviderSnapshot,
  refreshCodexOAuthIfNeeded,
} from '../src/provider-management/index.js';

function makeFakeCodexJwt(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'user-123',
      'https://api.openai.com/auth': { chatgpt_account_id: accountId },
    }),
  ).toString('base64url');
  return `${header}.${payload}.signature`;
}

describe('provider OAuth service', () => {
  const tempDirs: string[] = [];

  async function createTempRoot(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'duya-oauth-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('creates RFC 7636 PKCE pair and parses authorization inputs', () => {
    const pair = createPkcePair();
    expect(pair.verifier.length).toBeGreaterThanOrEqual(43);
    expect(pair.challenge.length).toBeGreaterThanOrEqual(43);
    expect(pair.challenge).not.toContain('=');

    expect(
      parseOAuthAuthorizationInput('http://localhost:1455/auth/callback?code=abc123&state=st456'),
    ).toEqual({ code: 'abc123', state: 'st456' });
    expect(parseOAuthAuthorizationInput('code123#state456')).toEqual({
      code: 'code123',
      state: 'state456',
    });
    expect(parseOAuthAuthorizationInput('raw-code')).toEqual({ code: 'raw-code' });
  });

  it('extracts chatgpt_account_id from JWT payload', () => {
    const jwt = makeFakeCodexJwt('acct_codex_999');
    expect(extractChatGptAccountIdFromJwt(jwt)).toBe('acct_codex_999');
    expect(extractChatGptAccountIdFromJwt('invalid')).toBeNull();
  });

  it('completes OpenAI Codex OAuth login, injects models, refreshes token, and logs out', async () => {
    const root = await createTempRoot();
    const files = providerFilePaths(root);
    const initialAccess = makeFakeCodexJwt('acct_initial');
    const refreshedAccess = makeFakeCodexJwt('acct_refreshed');

    const manager = createProviderOAuthManager({
      files,
      serialize: (task) => task(),
      openBrowserImpl: () => {},
      fetchImpl: async (url) => {
        if (url === 'https://auth.openai.com/oauth/token') {
          return new Response(
            JSON.stringify({
              access_token: initialAccess,
              refresh_token: 'rt_initial',
              expires_in: 3600,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    const started = await manager.start({
      oauthProviderId: 'openai-codex',
      method: 'browser',
      setAsDefault: true,
      openBrowser: false,
    });
    expect(started.state).toBe('pending');
    expect(started.authorizeUrl).toContain('https://auth.openai.com/oauth/authorize');

    const stateParam = new URL(started.authorizeUrl!).searchParams.get('state')!;
    const completed = await manager.submitInput({
      sessionId: started.sessionId,
      input: `http://localhost:1455/auth/callback?code=codex_code_1&state=${stateParam}`,
    });

    expect(completed.state).toBe('completed');
    expect(completed.providerId).toBe('openai-codex');
    expect(completed.accountId).toBe('acct_initial');
    expect(completed.injectedModels).toContain('gpt-6.1-sol');
    expect(completed.injectedModels).toContain('gpt-5.3-codex');

    const snapshot = await readProviderSnapshot(files);
    expect(snapshot.providers['openai-codex']?.providerType).toBe('openai-codex');
    expect(snapshot.model.provider).toBe('openai-codex');
    expect(snapshot.secrets[providerSecretPath('openai-codex')]).toBe(initialAccess);
    expect(snapshot.secrets[providerOAuthRefreshPath('openai-codex')]).toBe('rt_initial');
    expect(snapshot.secrets[providerOAuthAccountIdPath('openai-codex')]).toBe('acct_initial');

    // Force token expiration and verify silent refresh persists updated tokens.
    const expiredSecrets = {
      ...snapshot.secrets,
      [providerOAuthExpiresPath('openai-codex')]: String(Date.now() - 10_000),
    };
    await fs.writeFile(files.secretsPath, JSON.stringify(expiredSecrets, null, 2));

    const refreshed = await refreshCodexOAuthIfNeeded(root, 'openai-codex', async () =>
      new Response(
        JSON.stringify({
          access_token: refreshedAccess,
          refresh_token: 'rt_next',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(refreshed).toEqual({
      accessToken: refreshedAccess,
      accountId: 'acct_refreshed',
    });

    // Logout removes all stored OAuth secrets.
    await manager.logout('openai-codex');
    const afterLogout = await readProviderSnapshot(files);
    expect(afterLogout.secrets[providerSecretPath('openai-codex')]).toBeUndefined();
    expect(afterLogout.secrets[providerOAuthRefreshPath('openai-codex')]).toBeUndefined();
    expect(afterLogout.secrets[providerOAuthAccountIdPath('openai-codex')]).toBeUndefined();
  });

  it('completes OpenRouter PKCE OAuth login and injects provider + key', async () => {
    const root = await createTempRoot();
    const files = providerFilePaths(root);

    const manager = createProviderOAuthManager({
      files,
      serialize: (task) => task(),
      openBrowserImpl: () => {},
      fetchImpl: async (url) => {
        if (url === 'https://openrouter.ai/api/v1/auth/keys') {
          return new Response(JSON.stringify({ key: 'sk-or-v1-test-key' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const started = await manager.start({
      oauthProviderId: 'openrouter',
      openBrowser: false,
    });
    expect(started.state).toBe('pending');
    expect(started.authorizeUrl).toContain('https://openrouter.ai/auth');

    const completed = await manager.submitInput({
      sessionId: started.sessionId,
      input: 'or_code_xyz',
    });
    expect(completed.state).toBe('completed');
    expect(completed.providerId).toBe('openrouter');

    const snapshot = await readProviderSnapshot(files);
    expect(snapshot.providers.openrouter?.providerType).toBe('openrouter');
    expect(snapshot.secrets[providerSecretPath('openrouter')]).toBe('sk-or-v1-test-key');
  });
});
