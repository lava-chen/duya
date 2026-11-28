import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from '@iarna/toml';
import type { GatewayInitConfig, GatewayPlatformEntry, GatewayProxyConfig, HostGatewayLogger } from './types.js';

/**
 * Default gateway workspace when `channels.workspace` is absent.
 * Resolves under `~/.duya/workspace`.
 */
export function getDefaultGatewayWorkspace(): string {
  return path.join(os.homedir(), '.duya', 'workspace');
}

/**
 * Resolve the gateway working directory from its Host init config, falling back
 * to `~/.duya/workspace` and expanding leading `~`.
 */
export function resolveGatewayWorkspace(initConfig?: Pick<GatewayInitConfig, 'workingDirectory'>): string {
  const raw = initConfig?.workingDirectory?.trim();
  if (!raw) return getDefaultGatewayWorkspace();
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

/** Resolve and ensure the gateway workspace directory exists on disk. */
export function prepareGatewayWorkspace(initConfig?: Pick<GatewayInitConfig, 'workingDirectory'>): string {
  const workspace = resolveGatewayWorkspace(initConfig);
  fs.mkdirSync(workspace, { recursive: true });
  return workspace;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readTomlSync(filePath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return {};
    return asRecord(parse(raw)) ?? {};
  } catch {
    return {};
  }
}

function readSecretsSync(filePath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return {};
    return asRecord(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

function getNestedValue(obj: Record<string, unknown>, dotPath: string): unknown {
  const parts = dotPath.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    const rec = asRecord(current);
    if (!rec || !(part in rec)) return undefined;
    current = rec[part];
  }
  return current;
}

function readSecretValue(secrets: Record<string, unknown>, dotPath: string): unknown {
  if (dotPath in secrets && secrets[dotPath] !== undefined) {
    return secrets[dotPath];
  }
  return getNestedValue(secrets, dotPath);
}

function readStringValue(
  config: Record<string, unknown>,
  secrets: Record<string, unknown>,
  dotPath: string,
): string | undefined {
  const secretVal = readSecretValue(secrets, dotPath);
  if (typeof secretVal === 'string' && secretVal.trim().length > 0) return secretVal;
  const configVal = getNestedValue(config, dotPath);
  if (typeof configVal === 'string' && configVal.trim().length > 0) return configVal;
  return undefined;
}

function toStringRecord(record: Record<string, unknown> | undefined): Record<string, string> {
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === 'string' && v.trim().length > 0) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Build a complete `GatewayInitConfig` directly from `config.toml` and
 * `secrets.json` inside `dataRoot` (plus `TELEGRAM_BOT_TOKEN_*` env vars).
 *
 * This replaces Electron-only `ConfigStore` reads so standalone Host and
 * Desktop agree on the exact same disk configuration.
 */
export function buildGatewayInitConfigFromFiles(
  dataRoot: string,
  options: { env?: NodeJS.ProcessEnv; logger?: HostGatewayLogger } = {},
): GatewayInitConfig {
  const env = options.env ?? process.env;
  const configDoc = readTomlSync(path.join(dataRoot, 'config.toml'));
  const secretsDoc = readSecretsSync(path.join(dataRoot, 'secrets.json'));

  const channels = asRecord(configDoc.channels) ?? {};
  const adapters = asRecord(channels.adapters) ?? {};
  const platforms: GatewayPlatformEntry[] = [];

  // Weixin / iLink accounts
  const weixin = asRecord(adapters.weixin);
  const weixinAccounts = Array.isArray(weixin?.accounts) ? weixin.accounts : [];
  for (const rawAccount of weixinAccounts) {
    const account = asRecord(rawAccount);
    if (!account) continue;
    const accountId = String(account.account_id ?? '');
    const token =
      (typeof account.token === 'string' ? account.token : undefined) ??
      readStringValue(configDoc, secretsDoc, `channels.adapters.weixin.credentials.${accountId}.token`);
    if (!token?.trim()) {
      options.logger?.warn('Skipping weixin account with empty token', { accountId });
      continue;
    }
    platforms.push({
      platform: 'weixin',
      enabled: true,
      credentials: {
        botToken: token,
        ilinkBotId: accountId,
        baseUrl: typeof account.base_url === 'string' && account.base_url ? account.base_url : 'https://ilinkai.weixin.qq.com',
        cdnBaseUrl: typeof account.cdn_base_url === 'string' && account.cdn_base_url ? account.cdn_base_url : 'https://novac2c.cdn.weixin.qq.com/c2c',
      },
    });
  }
  if (weixinAccounts.length === 0 && weixin?.enabled === true) {
    const token = readStringValue(configDoc, secretsDoc, 'channels.adapters.weixin.credentials.token');
    const accountId = typeof weixin.id === 'string' ? weixin.id : '';
    if (token?.trim() && accountId.trim()) {
      platforms.push({
        platform: 'weixin',
        enabled: true,
        credentials: {
          botToken: token,
          ilinkBotId: accountId,
          baseUrl: typeof weixin.base_url === 'string' && weixin.base_url ? weixin.base_url : 'https://ilinkai.weixin.qq.com',
          cdnBaseUrl: typeof weixin.cdn_base_url === 'string' && weixin.cdn_base_url ? weixin.cdn_base_url : 'https://novac2c.cdn.weixin.qq.com/c2c',
        },
      });
    }
  }

  // Telegram (primary + accounts[] + TELEGRAM_BOT_TOKEN_<ACCOUNT>)
  const telegram = asRecord(adapters.telegram);
  const telegramCreds = asRecord(telegram?.credentials);
  const telegramToken =
    readStringValue(configDoc, secretsDoc, 'channels.adapters.telegram.credentials.token') ??
    (typeof telegramCreds?.token === 'string' ? telegramCreds.token : undefined);
  const telegramOptions = asRecord(telegram?.options) ?? {};
  const telegramAccounts = Array.isArray(telegram?.accounts) ? telegram.accounts : [];

  const telegramEntries: Array<{ token: string; account?: string }> = [];
  if (telegram?.enabled === true && telegramToken?.trim()) {
    telegramEntries.push({ token: telegramToken.trim() });
  }
  for (const [key, val] of Object.entries(env)) {
    const match = /^TELEGRAM_BOT_TOKEN_(.+)$/.exec(key);
    const suffix = match?.[1];
    if (suffix && typeof val === 'string' && val.trim()) {
      const account = suffix.toLowerCase();
      if (!telegramEntries.some((entry) => entry.token === val.trim())) {
        telegramEntries.push({ token: val.trim(), account });
      }
    }
  }
  for (const rawAcc of telegramAccounts) {
    const acc = asRecord(rawAcc);
    if (!acc) continue;
    const accToken = typeof acc.token === 'string' ? acc.token : undefined;
    const accName = (typeof acc.name === 'string' ? acc.name : undefined) ?? (typeof acc.account === 'string' ? acc.account : undefined);
    if (accToken?.trim() && !telegramEntries.some((entry) => entry.token === accToken.trim())) {
      telegramEntries.push({ token: accToken.trim(), ...(accName ? { account: accName } : {}) });
    }
  }
  for (const entry of telegramEntries) {
    const opts: Record<string, unknown> = { ...telegramOptions };
    if (entry.account) opts.account = entry.account;
    platforms.push({
      platform: 'telegram',
      enabled: true,
      credentials: { token: entry.token },
      options: opts,
    });
  }

  // QQ
  const qq = asRecord(adapters.qq);
  const qqCreds = asRecord(qq?.credentials);
  const qqAppId = typeof qq?.app_id === 'string' ? qq.app_id : undefined;
  const qqAppSecret =
    readStringValue(configDoc, secretsDoc, 'channels.adapters.qq.credentials.app_secret') ??
    (typeof qqCreds?.app_secret === 'string' ? qqCreds.app_secret : undefined);
  if (qq?.enabled === true && qqAppId && qqAppSecret) {
    platforms.push({
      platform: 'qq',
      enabled: true,
      credentials: { appId: qqAppId, appSecret: qqAppSecret },
    });
  }

  // Feishu
  const feishu = asRecord(adapters.feishu);
  const feishuCreds = asRecord(feishu?.credentials);
  const feishuAppId = typeof feishu?.app_id === 'string' ? feishu.app_id : undefined;
  const feishuAppSecret =
    readStringValue(configDoc, secretsDoc, 'channels.adapters.feishu.credentials.app_secret') ??
    (typeof feishuCreds?.app_secret === 'string' ? feishuCreds.app_secret : undefined);
  if (feishu?.enabled === true && feishuAppId && feishuAppSecret) {
    platforms.push({
      platform: 'feishu',
      enabled: true,
      credentials: { appId: feishuAppId, appSecret: feishuAppSecret },
    });
  }

  // Generic passthrough for any other enabled adapters (e.g. discord, slack, signal, bluebubbles, etc.)
  const handledPlatforms = new Set(['weixin', 'telegram', 'qq', 'feishu']);
  for (const [platform, rawAdapter] of Object.entries(adapters)) {
    if (handledPlatforms.has(platform)) continue;
    const adapter = asRecord(rawAdapter);
    if (!adapter || adapter.enabled !== true) continue;
    const rawCreds = asRecord(adapter.credentials) ?? {};
    const mergedCreds: Record<string, string> = toStringRecord(rawCreds);
    for (const [k, v] of Object.entries(adapter)) {
      if (k === 'enabled' || k === 'credentials' || k === 'options' || k === 'accounts') continue;
      if (typeof v === 'string' && v.trim() && !(k in mergedCreds)) {
        mergedCreds[k] = v;
      }
    }
    const secretCreds = asRecord(readSecretValue(secretsDoc, `channels.adapters.${platform}.credentials`));
    if (secretCreds) {
      Object.assign(mergedCreds, toStringRecord(secretCreds));
    }
    // Also merge flat dotted secrets matching `channels.adapters.<platform>.credentials.<field>`
    const prefix = `channels.adapters.${platform}.credentials.`;
    for (const [key, value] of Object.entries(secretsDoc)) {
      if (key.startsWith(prefix) && typeof value === 'string' && value.trim()) {
        mergedCreds[key.slice(prefix.length)] = value;
      }
    }
    const opts = asRecord(adapter.options);
    platforms.push({
      platform,
      enabled: true,
      credentials: mergedCreds,
      ...(opts ? { options: opts } : {}),
    });
  }

  const autoStart = channels.auto_start === true;
  const proxyUrl = typeof channels.proxy_url === 'string' && channels.proxy_url.trim() ? channels.proxy_url.trim() : undefined;
  const workspaceRaw = typeof channels.workspace === 'string' ? channels.workspace : '';
  const workingDirectory = workspaceRaw.trim() ? workspaceRaw : getDefaultGatewayWorkspace();

  const proxyRaw = asRecord(configDoc.gateway_proxy);
  const proxyChannels: Record<string, boolean> = {};
  const rawProxyChannels = asRecord(proxyRaw?.channels);
  if (rawProxyChannels) {
    for (const [k, v] of Object.entries(rawProxyChannels)) {
      if (typeof v === 'boolean') proxyChannels[k] = v;
    }
  }
  const proxyConfig: GatewayProxyConfig = {
    globalEnabled: typeof proxyRaw?.global_enabled === 'boolean' ? proxyRaw.global_enabled : true,
    channels: proxyChannels,
  };

  return {
    platforms,
    autoStart,
    ...(proxyUrl ? { proxyUrl } : {}),
    proxyConfig,
    workingDirectory,
    profileRoutes: channels.profile_routes ?? [],
  };
}
