import { resolveDataRoot } from '@duya/data/data-paths';
import {
  GatewayProcessSupervisor,
  HostGatewayService,
  prepareGatewayWorkspace,
  resolveGatewayEntryPath,
  type GatewayInitConfig,
  type GatewayProxyConfig,
  type GatewaySessionState,
} from '@duya/host/gateway';
import type {
  GatewayAdapterStatusSnapshot,
  GatewayChannelInfo,
  GatewayChannelListItem,
  GatewayChannelSendInput,
  GatewayChannelSendResult,
  GatewayFeishuQrBeginResult,
  GatewayFeishuQrPollInput,
  GatewayFeishuQrPollResult,
  GatewayPlatformItem,
  GatewayPlatformStatus,
  GatewayRestartResult,
  GatewayStartOptions,
  GatewayStartResult,
  GatewayStatusResult,
  GatewayStopResult,
  HostGatewayControlApiV1,
} from '@duya/agent-protocol/gateway-control';
import type { ChannelAddress, ChannelInboundAttachment, ChannelInboundEnvelope } from '@duya/agent-protocol/channels';
import { execSync } from 'child_process';
import { getLogger, LogComponent } from '../logging/logger';
import { testBridgeChannel } from '../services/network/bridge-tester';
import { getAgentServerPort } from '../agents/agent-server-lifecycle';
import { getDefaultGatewayWorkspace } from './config';
import { getConfigStore } from '../config/store-instance';
import type { ChannelAdapterEntry } from '../config/schema';
import { wakeForInbound } from '../wake/channels';
import { botAgentIdFromSession } from '../automation/provider';
import { persistInboundAttachment } from '../channels/attachment-store';
import { interruptCronSession } from '../automation/agent-run';
import { gatewayConfigEvents } from './config-events';
import {
  getChannelAllowlist,
  addChannelAllowlistEntry,
  removeChannelAllowlistEntry,
} from './channel-directory';
import {
  getDesktopHostLocalGatewayAllowlistApi,
  getDesktopHostLocalGatewayDirectoryApi,
  getDesktopHostLocalGatewayMessageMirrorApi,
  getDesktopHostLocalGatewayThreadApi,
  getDesktopHostLocalGatewayUserMapApi,
  getDesktopHostLocalSessionApi,
  getDesktopHostLocalSettingsApi,
  getDesktopHostSessionApi,
} from '../cli/desktop-host-api';

const logger = getLogger();

let _desktopGatewayService: HostGatewayService | null = null;

function parseStoredSetting(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

async function persistInboundAttachmentRefs(
  sessionId: string,
  platform: string,
  rawRefs: unknown,
): Promise<{ attachments: ChannelInboundAttachment[]; skippedLines: string[] }> {
  const attachments: ChannelInboundAttachment[] = [];
  const skippedLines: string[] = [];
  if (!Array.isArray(rawRefs)) return { attachments, skippedLines };

  const ownerId =
    botAgentIdFromSession(sessionId) ?? sessionId.replace(/[^\w.-]+/g, '_');

  for (const raw of rawRefs) {
    const ref = raw as { name?: unknown; path?: unknown };
    if (typeof ref?.path !== 'string' || !ref.path) continue;
    const name = typeof ref.name === 'string' && ref.name ? ref.name : 'file';
    const result = await persistInboundAttachment(
      ownerId,
      platform,
      { kind: 'path', path: ref.path },
      name,
    );
    if (result.attachment) {
      attachments.push(result.attachment);
    } else {
      skippedLines.push(`[attachment skipped: ${result.skippedReason ?? 'unknown reason'}]`);
    }
  }
  return { attachments, skippedLines };
}

export function getOrBuildInitConfig(): GatewayInitConfig {
  const platforms: Array<{ platform: string; enabled: boolean; credentials: Record<string, string>; options?: Record<string, unknown> }> = [];
  const configStore = getConfigStore();
  const adapters = configStore.getByPath('channels.adapters') as Record<string, ChannelAdapterEntry> | undefined;

  // Weixin
  const weixinAdapter = adapters?.weixin;
  const weixinAccounts = (weixinAdapter?.accounts as Array<Record<string, unknown>> | undefined) ?? [];
  for (const account of weixinAccounts) {
    const accountId = String(account.account_id ?? '');
    const token =
      (account.token as string | undefined) ||
      (configStore.getByPath(`channels.adapters.weixin.credentials.${accountId}.token`) as string | undefined);
    if (!token?.trim()) {
      logger.warn('Skipping weixin account with empty token', { accountId }, LogComponent.Gateway);
      continue;
    }
    platforms.push({
      platform: 'weixin',
      enabled: true,
      credentials: {
        botToken: token,
        ilinkBotId: accountId,
        baseUrl: (account.base_url as string) || 'https://ilinkai.weixin.qq.com',
        cdnBaseUrl: (account.cdn_base_url as string) || 'https://novac2c.cdn.weixin.qq.com/c2c',
      },
    });
  }

  // Telegram
  const telegramAdapter = adapters?.telegram as Record<string, unknown> | undefined;
  const telegramCredentials = telegramAdapter?.credentials as Record<string, unknown> | undefined;
  const telegramToken = telegramCredentials?.token as string | undefined;
  const telegramOptions = (telegramAdapter?.options as Record<string, unknown> | undefined) ?? {};
  const telegramAccounts = (telegramAdapter?.accounts as Array<Record<string, unknown>> | undefined) ?? [];

  const telegramEntries: Array<{ token: string; account?: string }> = [];
  if (telegramAdapter?.enabled && telegramToken) {
    telegramEntries.push({ token: telegramToken });
  }
  for (const [key, val] of Object.entries(process.env)) {
    const m = /^TELEGRAM_BOT_TOKEN_(.+)$/.exec(key);
    const suffix = m?.[1];
    if (suffix && typeof val === 'string' && val.trim()) {
      const account = suffix.toLowerCase();
      if (!telegramEntries.some((e) => e.token === val.trim())) {
        telegramEntries.push({ token: val.trim(), account });
      }
    }
  }
  for (const acc of telegramAccounts) {
    const accToken = acc.token as string | undefined;
    const accName = (acc.name as string | undefined) ?? (acc.account as string | undefined);
    if (accToken?.trim() && !telegramEntries.some((e) => e.token === accToken.trim())) {
      telegramEntries.push({ token: accToken.trim(), account: accName });
    }
  }
  for (const entry of telegramEntries) {
    const options: Record<string, unknown> = { ...telegramOptions };
    if (entry.account) options.account = entry.account;
    platforms.push({
      platform: 'telegram',
      enabled: true,
      credentials: { token: entry.token },
      options,
    });
  }

  // QQ
  const qq = adapters?.qq as Record<string, unknown> | undefined;
  const qqCredentials = qq?.credentials as Record<string, unknown> | undefined;
  const qqAppId = qq?.app_id as string | undefined;
  const qqAppSecret = qqCredentials?.app_secret as string | undefined;
  if (qq?.enabled && qqAppId && qqAppSecret) {
    platforms.push({
      platform: 'qq',
      enabled: true,
      credentials: { appId: qqAppId, appSecret: qqAppSecret },
    });
  }

  // Feishu
  const feishu = adapters?.feishu as Record<string, unknown> | undefined;
  const feishuCredentials = feishu?.credentials as Record<string, unknown> | undefined;
  const feishuAppId = feishu?.app_id as string | undefined;
  const feishuAppSecret = feishuCredentials?.app_secret as string | undefined;
  if (feishu?.enabled && feishuAppId && feishuAppSecret) {
    platforms.push({
      platform: 'feishu',
      enabled: true,
      credentials: { appId: feishuAppId, appSecret: feishuAppSecret },
    });
  }

  const channels = (configStore.getByPath('channels') ?? {}) as {
    auto_start?: boolean;
    workspace?: string;
    profile_routes?: unknown;
  };
  const autoStart = channels.auto_start === true;
  const workspace = channels.workspace ?? '';
  const workingDirectory = workspace && workspace.trim() ? workspace : getDefaultGatewayWorkspace();

  const proxyRaw = configStore.getByPath('gateway_proxy') as { global_enabled?: boolean; channels?: Record<string, boolean> } | undefined;
  const proxyConfig: GatewayProxyConfig = {
    globalEnabled: proxyRaw?.global_enabled ?? true,
    channels: proxyRaw?.channels ?? {},
  };

  return {
    platforms,
    autoStart,
    proxyConfig,
    workingDirectory,
    profileRoutes: channels.profile_routes ?? [],
  };
}

/**
 * Shared Host-owned Gateway service for Desktop Main.
 *
 * Delegates subprocess lifecycle, config assembly, allowlist gating, slash
 * commands, and HTTP control-plane operations to `@duya/host/gateway`, while
 * routing inbound message wakes through Desktop's `wakeForInbound`.
 */
export function getDesktopGatewayService(): HostGatewayService {
  if (_desktopGatewayService) return _desktopGatewayService;

  _desktopGatewayService = new HostGatewayService({
    dataRoot: resolveDataRoot(),
    resolveGatewayPath: () => resolveGatewayEntryPath(),
    getInitConfig: () => getOrBuildInitConfig(),
    logger: {
      debug: (message, fields) => getLogger().debug(message, fields, LogComponent.Gateway),
      info: (message, fields) => getLogger().info(message, fields, LogComponent.Gateway),
      warn: (message, fields) => getLogger().warn(message, fields, LogComponent.Gateway),
      error: (message, error, fields) => getLogger().error(message, error, fields, LogComponent.Gateway),
    },
    sessionApi: {
      get: (id, opts) => getDesktopHostSessionApi().get(id, opts),
      create: (input) => getDesktopHostSessionApi().create(input),
      update: (id, expected, patch) => getDesktopHostSessionApi().update(id, expected, patch),
    },
    workspaceApi: {
      registerLocalDirectory: (dir) => getDesktopHostSessionApi().registerLocalDirectory(dir),
    },
    localSessionApi: {
      readLocalSession: (id, opts) => getDesktopHostLocalSessionApi().readLocalSession(id, opts),
    },
    settingsApi: {
      getSetting: (key) => getDesktopHostLocalSettingsApi().getSetting(key),
      getSettings: () => getDesktopHostLocalSettingsApi().getSettings(),
      setSetting: (key, value) => getDesktopHostLocalSettingsApi().setSetting(key, value),
    },
    gatewayUserMapApi: {
      findGatewayUserMapping: (p, chatId) => getDesktopHostLocalGatewayUserMapApi().findGatewayUserMapping(p, chatId),
      findGatewayUserMappingBySession: (sId) => getDesktopHostLocalGatewayUserMapApi().findGatewayUserMappingBySession(sId),
      listGatewayUserMappings: (p) => getDesktopHostLocalGatewayUserMapApi().listGatewayUserMappings(p),
      upsertGatewayUserMapping: (input) => getDesktopHostLocalGatewayUserMapApi().upsertGatewayUserMapping(input),
    },
    gatewayDirectoryApi: {
      listGatewayChannels: (p) => getDesktopHostLocalGatewayDirectoryApi().listGatewayChannels(p),
      replaceGatewayChannels: (p, ch) => getDesktopHostLocalGatewayDirectoryApi().replaceGatewayChannels(p, ch),
    },
    gatewayAllowlistApi: {
      getGatewayAllowlist: () => getDesktopHostLocalGatewayAllowlistApi().getGatewayAllowlist(),
      isGatewayUserAllowed: (p, uid) => getDesktopHostLocalGatewayAllowlistApi().isGatewayUserAllowed(p, uid),
      addGatewayAllowlistEntry: (p, uid) => getDesktopHostLocalGatewayAllowlistApi().addGatewayAllowlistEntry(p, uid),
      removeGatewayAllowlistEntry: (p, uid) => getDesktopHostLocalGatewayAllowlistApi().removeGatewayAllowlistEntry(p, uid),
    },
    gatewayMessageMirrorApi: {
      appendGatewayMessageMirror: (input) => getDesktopHostLocalGatewayMessageMirrorApi().appendGatewayMessageMirror(input),
    },
    gatewayThreadApi: {
      getGatewayThreadTitle: (sId) => getDesktopHostLocalGatewayThreadApi().getGatewayThreadTitle(sId),
      ensureGatewayThread: (input) => getDesktopHostLocalGatewayThreadApi().ensureGatewayThread(input),
      resetGatewayThread: (input) => getDesktopHostLocalGatewayThreadApi().resetGatewayThread(input),
      setGatewayThreadTitle: (input) => getDesktopHostLocalGatewayThreadApi().setGatewayThreadTitle(input),
      touchGatewayThread: (sId, updatedAt) => getDesktopHostLocalGatewayThreadApi().touchGatewayThread(sId, updatedAt),
    },
    isExecutionReady: () => Boolean(getAgentServerPort()),
    dispatchInbound: async (ctx) => {
      const address: ChannelAddress = {
        platform: ctx.platform as ChannelAddress['platform'],
        chat: ctx.platformChatId,
      };
      let attachments: ChannelInboundAttachment[] = [];
      const skippedLines: string[] = [];
      try {
        const persisted = await persistInboundAttachmentRefs(ctx.sessionId, ctx.platform, ctx.options.attachments);
        attachments = persisted.attachments;
        skippedLines.push(...persisted.skippedLines);
      } catch (err) {
        getLogger().warn(
          '[gateway:inbound] attachment persistence failed — waking without attachments',
          { sessionId: ctx.sessionId, error: err instanceof Error ? err.message : String(err) },
          LogComponent.Gateway,
        );
      }

      const text = skippedLines.length > 0 ? [ctx.prompt, ...skippedLines].join('\n') : ctx.prompt;
      const envelope: ChannelInboundEnvelope = {
        address,
        sender: 'unknown',
        text,
        reaction: null,
        attachments: attachments.length > 0 ? attachments : undefined,
      };
      wakeForInbound(ctx.sessionId, envelope);
    },
    dispatchReaction: async (sessionId, envelope) => {
      wakeForInbound(sessionId, envelope);
    },
    interruptSession: async (sessionId) => {
      try {
        interruptCronSession(sessionId);
        return true;
      } catch {
        return false;
      }
    },
  });

  return _desktopGatewayService;
}

export function getDesktopGatewaySupervisor(): GatewayProcessSupervisor {
  return getDesktopGatewayService().supervisor;
}

export function createDesktopGatewayControlDelegate(): HostGatewayControlApiV1 {
  return {
    getGatewayStatus: (): Promise<GatewayStatusResult> => getDesktopGatewayService().getGatewayStatus(),
    startGateway: (options?: GatewayStartOptions): Promise<GatewayStartResult> =>
      getDesktopGatewayService().startGateway(options),
    stopGateway: (): Promise<GatewayStopResult> => getDesktopGatewayService().stopGateway(),
    restartGateway: (options?: GatewayStartOptions): Promise<GatewayRestartResult> =>
      getDesktopGatewayService().restartGateway(options),
    listChannels: (platform?: string): Promise<readonly GatewayChannelListItem[]> =>
      getDesktopGatewayService().listChannels(platform),
    getChannel: (id: string): Promise<GatewayChannelInfo | null> =>
      getDesktopGatewayService().getChannel(id),
    listPlatforms: (): Promise<readonly GatewayPlatformItem[]> =>
      getDesktopGatewayService().listPlatforms(),
    getPlatformStatus: (platform: string): Promise<GatewayPlatformStatus> =>
      getDesktopGatewayService().getPlatformStatus(platform),
    listPlatformStatuses: (): Promise<readonly GatewayPlatformStatus[]> =>
      getDesktopGatewayService().listPlatformStatuses(),
    sendChannelMessage: (input: GatewayChannelSendInput): Promise<GatewayChannelSendResult> =>
      getDesktopGatewayService().sendChannelMessage(input),
    beginFeishuQr: (domain?: string): Promise<GatewayFeishuQrBeginResult> =>
      getDesktopGatewayService().beginFeishuQr(domain),
    pollFeishuQr: (begin: GatewayFeishuQrPollInput, domain?: string): Promise<GatewayFeishuQrPollResult> =>
      getDesktopGatewayService().pollFeishuQr(begin, domain),
  };
}

export function getSessionStates(): Map<string, GatewaySessionState> {
  return getDesktopGatewayService().getSessionStates();
}

export function getSessionState(sessionId: string): GatewaySessionState | undefined {
  return getDesktopGatewayService().getSessionState(sessionId);
}

export function createOrResetGatewaySession(sessionId: string, channel: string): void {
  const states = getSessionStates();
  const existing = states.get(sessionId);
  if (existing && existing.state !== 'terminating' && existing.state !== 'error') {
    existing.bridgeChannel = channel;
    existing.lastActivityAt = Date.now();
    return;
  }
  states.set(sessionId, {
    sessionId,
    state: 'starting',
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    bridgeChannel: channel,
    titleGenerated: false,
  });
}

export function resetGatewaySession(sessionId: string): void {
  const states = getSessionStates();
  const existing = states.get(sessionId);
  if (existing) existing.state = 'terminating';
  states.delete(sessionId);
}

export async function resolveOrCreateGatewaySession(
  platform: string,
  platformChatId: string,
  platformUserId: string,
): Promise<string> {
  return getDesktopGatewayService().resolveOrCreateGatewaySession(platform, platformChatId, platformUserId);
}

export async function handleGatewayMessage(
  msg: Record<string, unknown>,
  _onAuthFailure?: () => void,
): Promise<void> {
  await getDesktopGatewayService().handleSubprocessMessage(msg);
}

export function requestChannelSend(
  platform: string,
  platformChatId: string,
  text: string,
  filePath?: string,
): Promise<{ ok: boolean; error?: string; platformMsgId?: string }> {
  return getDesktopGatewayService().sendDirectChannelMessage(platform, platformChatId, text, filePath);
}

export function sendToGatewayProcess(data: Record<string, unknown>): void {
  getDesktopGatewayService().supervisor.send(data);
}

export async function forwardToGateway(sessionId: string, event: Record<string, unknown>): Promise<void> {
  await getDesktopGatewayService().forwardOutboundEvent(sessionId, event);
}

export function isGatewaySession(sessionId: string): boolean {
  return getDesktopGatewayService().isGatewaySession(sessionId);
}

interface ElectronIpcMain {
  handle(channel: string, listener: (...args: never[]) => unknown): void;
}

function electronIpcMain(): ElectronIpcMain | undefined {
  try {
    const { ipcMain } = require('electron') as { ipcMain?: ElectronIpcMain };
    return ipcMain && typeof ipcMain.handle === 'function' ? ipcMain : undefined;
  } catch {
    return undefined;
  }
}

export function registerGatewayIpcHandlers(): void {
  const service = getDesktopGatewayService();

  gatewayConfigEvents.onConfigChanged((payload) => {
    service.scheduleReloadOnConfigChange(payload.source);
  });

  const ipcMain = electronIpcMain();
  if (!ipcMain) {
    logger.warn(
      'gateway IPC handlers not registered: no Electron renderer bridge in this host',
      undefined,
      LogComponent.Gateway,
    );
    return;
  }

  ipcMain.handle('gateway:start', async () => {
    try {
      const res = await service.startGateway({ wait: true, timeoutMs: 30_000 });
      if (res.warning) {
        return { success: false, error: res.warning };
      }
      return { success: true };
    } catch (err) {
      getLogger().error('Failed to start gateway', err instanceof Error ? err : new Error(String(err)), undefined, LogComponent.Gateway);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('gateway:stop', async () => {
    await service.stopGateway();
    return { success: true };
  });

  ipcMain.handle('gateway:reload', async () => {
    try {
      await service.reloadGateway('ipc:gateway:reload');
      return { success: true };
    } catch (err) {
      getLogger().error('Gateway reload failed', err instanceof Error ? err : new Error(String(err)), undefined, LogComponent.Gateway);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('gateway:testChannel', async (_event, channel: string) => {
    return testBridgeChannel(channel);
  });

  ipcMain.handle('gateway:status', async () => {
    return {
      running: service.isRunning(),
      sessions: Array.from(service.getSessionStates().values()),
    };
  });

  ipcMain.handle('gateway:allowlist:list', async () => {
    return getChannelAllowlist();
  });

  ipcMain.handle('gateway:allowlist:add', async (_event, platform: string, platformUserId: string) => {
    await addChannelAllowlistEntry(platform, platformUserId);
    return { success: true };
  });

  ipcMain.handle('gateway:allowlist:remove', async (_event, platform: string, platformUserId: string) => {
    await removeChannelAllowlistEntry(platform, platformUserId);
    return { success: true };
  });

  ipcMain.handle('gateway:getStatus', async () => {
    const status = await service.getGatewayStatus();
    let autoStart = status.autoStart ?? false;
    try {
      const cfgAuto = (getConfigStore().getByPath('channels.auto_start') as boolean | undefined);
      if (typeof cfgAuto === 'boolean') autoStart = cfgAuto;
    } catch {
      // Best effort.
    }
    return {
      running: status.running,
      adapters: (status.adapters ?? []) as GatewayAdapterStatusSnapshot[],
      autoStart,
      _orphaned: false,
    };
  });

  ipcMain.handle('gateway:feishu:qr:begin', async (_event, domain?: string) => {
    return service.beginFeishuQr(domain);
  });

  ipcMain.handle(
    'gateway:feishu:qr:poll',
    async (_event, begin: { device_code: string; interval: number; expire_in: number }, domain?: string) => {
      return service.pollFeishuQr(begin, domain);
    },
  );

  ipcMain.handle('gateway:is_gateway_session', (_event, sessionId: string) => {
    return isGatewaySession(sessionId);
  });

  ipcMain.handle('gateway:getProxyStatus', async () => {
    function detectWindowsSystemProxy(): string | undefined {
      if (process.platform !== 'win32') return undefined;
      try {
        const enableOutput = execSync(
          'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable',
          { encoding: 'utf-8', timeout: 3000 },
        );
        if (!enableOutput.match(/ProxyEnable\s+REG_DWORD\s+(0x1|1)/)) return undefined;

        const serverOutput = execSync(
          'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer',
          { encoding: 'utf-8', timeout: 3000 },
        );
        const serverMatch = serverOutput.match(/ProxyServer\s+REG_SZ\s+(\S+)/);
        if (!serverMatch?.[1]) return undefined;

        const proxyServer = serverMatch[1];
        const httpsMatch = proxyServer.match(/https=([^;]+)/);
        if (httpsMatch) return `http://${httpsMatch[1]}`;
        const httpMatch = proxyServer.match(/http=([^;]+)/);
        if (httpMatch) return `http://${httpMatch[1]}`;
        if (proxyServer.includes(':')) return `http://${proxyServer}`;
      } catch {
        // Ignore Windows registry lookup failures.
      }
      return undefined;
    }

    const envProxy =
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy;
    const systemProxy = detectWindowsSystemProxy();

    return {
      success: true,
      status: {
        configured: undefined,
        env: envProxy,
        system: systemProxy,
        effective: envProxy || systemProxy || undefined,
      },
    };
  });

  ipcMain.handle('gateway:get_config', async () => {
    try {
      const settings = await getDesktopHostLocalSettingsApi().getSettings();
      const getSetting = (key: string): unknown => parseStoredSetting(settings[key]);
      return {
        telegramToken: getSetting('telegram_bot_token'),
        qqAppId: getSetting('bridge_qq_app_id'),
        qqAppSecret: getSetting('bridge_qq_app_secret'),
        feishuAppId: getSetting('bridge_feishu_app_id'),
        feishuAppSecret: getSetting('bridge_feishu_app_secret'),
        weixinToken: getSetting('weixin_bot_token'),
        weixinAccountId: getSetting('weixin_account_id'),
        weixinBaseUrl: getSetting('weixin_base_url'),
      };
    } catch (err) {
      logger.warn('Failed to read gateway config through Host', {
        error: err instanceof Error ? err.message : String(err),
      }, LogComponent.Gateway);
      return {};
    }
  });

  getLogger().info('Registered gateway IPC handlers', undefined, LogComponent.Gateway);
}

export async function startGateway(): Promise<void> {
  logger.info('startGateway called', undefined, LogComponent.Gateway);
  await getDesktopGatewayService().startGateway({ wait: true, timeoutMs: 30_000 });
}

export { prepareGatewayWorkspace };
