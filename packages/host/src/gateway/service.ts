import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type {
  HostSessionApiV1,
  HostSessionPatch,
  HostSessionRecord,
  RunId,
  StartAgentRunInput,
  StartAgentRunResult,
} from '@duya/agent-protocol';
import type { ChannelInboundAttachment, ChannelInboundEnvelope } from '@duya/agent-protocol/channels';
import type {
  GatewayAdapterStatusSnapshot,
  GatewayChannelInfo,
  GatewayChannelListItem,
  GatewayChannelSendInput,
  GatewayChannelSendResult,
  GatewayConfigSummary,
  GatewayFeishuQrBeginResult,
  GatewayFeishuQrPollInput,
  GatewayFeishuQrPollResult,
  GatewayPlatformItem,
  GatewayPlatformStatus,
  GatewayRestartResult,
  GatewaySessionSnapshot,
  GatewayStartOptions,
  GatewayStartResult,
  GatewayStopResult,
  GatewayStatusResult,
  HostGatewayControlApiV1,
} from '@duya/agent-protocol/gateway-control';
import type { HostLocalGatewayAllowlistApiV1 } from '@duya/agent-protocol/gateway-allowlist';
import type { HostLocalGatewayDirectoryApiV1 } from '@duya/agent-protocol/gateway-directory';
import type { HostLocalGatewayMessageMirrorApiV1 } from '@duya/agent-protocol/gateway-message-mirror';
import type { HostLocalGatewayThreadApiV1 } from '@duya/agent-protocol/gateway-threads';
import type { HostLocalGatewayUserMapApiV1, GatewayUserMapping } from '@duya/agent-protocol/gateway-user-map';
import type { HostLocalSettingsApiV1 } from '@duya/agent-protocol/session-api';
import type { HostWorkspaceRegistrationApiV1 } from '@duya/agent-protocol/session-api';
import type { RunRepository } from '../repository-port.js';
import type { HostLocalSessionApiV1 } from '../local-session-api.js';
import { buildGatewayInitConfigFromFiles, prepareGatewayWorkspace } from './config.js';
import { GatewayProcessSupervisor } from './lifecycle.js';
import type {
  GatewayChannelStatus,
  GatewayInitConfig,
  GatewaySessionState,
  HostGatewayLogger,
} from './types.js';

const GATEWAY_PERMISSION_PROFILE = 'auto';
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const STATUS_REQUEST_TIMEOUT_MS = 5_000;
const SEND_REQUEST_TIMEOUT_MS = 15_000;
const QR_BEGIN_TIMEOUT_MS = 15_000;
const QR_POLL_TIMEOUT_MS = 300_000;
const MAX_GATEWAY_TITLE_LENGTH = 50;
const TERMINAL_TEXT_BUDGET_BYTES = 32_768;

const CN_STOP_WORDS = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一',
  '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '看', '好',
  '这', '他', '她', '它', '们', '那', '什么', '怎么', '如何', '哪个',
  '这个', '那个', '这些', '那些', '可以', '需要', '应该', '能够', '可能',
  '因为', '所以', '但是', '不过', '虽然', '如果', '的话', '而且', '或者',
  '吧', '吗', '呢', '啊', '哦', '嗯', '哈', '呀', '嘛', '呗', '请',
]);

const GATEWAY_HELP_TEXT = [
  '*Available Commands:*\n',
  '**Session**',
  '`/new` - Start a new session (alias: /reset)',
  '`/clear` - Clear the screen and start a new session',
  '`/stop` - Stop the current stream/session',
  '',
  '**Info**',
  '`/help` - Show available commands (alias: /?)',
  '`/status` - Show session info',
].join('\n');

export interface GatewayInboundDispatchContext {
  readonly sessionId: string;
  readonly prompt: string;
  readonly platform: string;
  readonly platformChatId: string;
  readonly platformUserId: string;
  readonly platformMsgId: string;
  readonly workingDirectory: string;
  readonly options: Record<string, unknown>;
}

export interface HostGatewayRunExecutionPort {
  startAgentRun(input: StartAgentRunInput): Promise<StartAgentRunResult>;
  cancelAgentRun(runId: RunId, reason?: string): Promise<{ requested: boolean }>;
  currentSessionAttempt(sessionId: string): { runId: string; epoch: number } | null;
}

export interface HostGatewayServiceOptions {
  readonly dataRoot: string;
  readonly attachmentsRoot?: string;
  readonly resolveGatewayPath?: () => string | undefined;
  readonly getInitConfig?: () => GatewayInitConfig | Promise<GatewayInitConfig>;
  readonly logger?: HostGatewayLogger;
  readonly sessionApi: Pick<HostSessionApiV1, 'get' | 'create' | 'update'>;
  readonly workspaceApi?: Pick<HostWorkspaceRegistrationApiV1, 'registerLocalDirectory'>;
  readonly localSessionApi?: Pick<HostLocalSessionApiV1, 'readLocalSession'>;
  readonly settingsApi: Pick<HostLocalSettingsApiV1, 'getSetting' | 'getSettings' | 'setSetting'>;
  readonly gatewayUserMapApi: HostLocalGatewayUserMapApiV1;
  readonly gatewayDirectoryApi: HostLocalGatewayDirectoryApiV1;
  readonly gatewayAllowlistApi: HostLocalGatewayAllowlistApiV1;
  readonly gatewayMessageMirrorApi: HostLocalGatewayMessageMirrorApiV1;
  readonly gatewayThreadApi: HostLocalGatewayThreadApiV1;
  readonly runExecution?: HostGatewayRunExecutionPort;
  readonly runs?: Pick<RunRepository, 'getRun' | 'listEvents'>;
  /** Optional Desktop override for dispatching inbound messages via wakeForInbound. */
  readonly dispatchInbound?: (ctx: GatewayInboundDispatchContext) => Promise<void> | void;
  /** Optional Desktop override for reaction wakes. */
  readonly dispatchReaction?: (sessionId: string, envelope: ChannelInboundEnvelope) => Promise<void> | void;
  /** Optional Desktop override for interrupting a running gateway session. */
  readonly interruptSession?: (sessionId: string, reason?: string) => Promise<boolean> | boolean;
  /** Optional check when Desktop relies on an external Agent Server before accepting inbound wakes. */
  readonly isExecutionReady?: () => boolean;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface ActiveInboundRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly platform: string;
  readonly platformChatId: string;
  deliveredViaSendMessage: boolean;
}

function parseSettingValue(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

export function generateGatewaySessionTitle(prompt: string, platform: string): string {
  let text = prompt.trim();
  if (!text) return `${platform} chat`;

  if (text.startsWith('/')) {
    const firstSpace = text.indexOf(' ');
    text = firstSpace > 0 ? text.slice(firstSpace + 1).trim() : '';
  }
  if (!text) return `${platform} chat`;

  text = text
    .replace(/^(请|帮忙|帮我|能不能|能否|可以|请帮我|能否帮我|我想|我需要|我要|我想问|我想知道|请问|想问一下|想问下)\s*/i, '')
    .replace(/^(please\s+|can\s+you\s+|could\s+you\s+|help\s+me\s+|i\s+want\s+to\s+|i\s+need\s+to\s+|how\s+do\s+i\s+|how\s+to\s+)/i, '')
    .trim();
  if (!text) return `${platform} chat`;

  const firstBreak = text.search(/[。！？.;!?\n]/);
  if (firstBreak > 0) {
    text = text.slice(0, firstBreak).trim();
  }

  const isChinese = /[\u4e00-\u9fa5]/.test(text);
  if (isChinese && text.length > 12) {
    const segments = text
      .split(/[，、]/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 3);
    if (segments.length > 0) {
      const scored = segments.map((seg) => {
        const chars = [...seg];
        const contentChars = chars.filter((c) => !CN_STOP_WORDS.has(c));
        const ratio = chars.length > 0 ? contentChars.length / chars.length : 0;
        const startsWithContent = contentChars.length > 0 && chars[0] === contentChars[0];
        return { seg, score: ratio * seg.length + (startsWithContent ? 2 : 0) };
      });
      scored.sort((a, b) => b.score - a.score);
      if (scored[0] && scored[0].score > 0) {
        text = scored[0].seg;
      }
    }
  }

  if (text.length > MAX_GATEWAY_TITLE_LENGTH) {
    text = text.slice(0, MAX_GATEWAY_TITLE_LENGTH);
    const lastSpace = text.lastIndexOf(' ');
    if (!isChinese && lastSpace > 10) {
      text = text.slice(0, lastSpace);
    }
    text = `${text}…`;
  }

  return text || `${platform} chat`;
}

function isFallbackGatewayTitle(title: string, platform: string): boolean {
  if (!title) return true;
  const lower = title.toLowerCase();
  const prefix = `${platform.toLowerCase()} `;
  if (!lower.startsWith(prefix)) return false;
  const rest = title.slice(prefix.length).trim();
  return /^(chat|reset)(\s+|$)/i.test(rest) || /\d/.test(rest);
}

function extractTerminalRunAssistantText(
  runs: Pick<RunRepository, 'listEvents'>,
  runId: string,
): string {
  const texts: string[] = [];
  let afterSeq = 0;
  for (;;) {
    const page = runs.listEvents(runId, afterSeq, 500);
    if (page.length === 0) break;
    for (const row of page) {
      try {
        const parsed = JSON.parse(row.envelope_json) as {
          payload?: { type?: unknown; text?: unknown };
        };
        if (parsed.payload?.type === 'assistant.text_block' && typeof parsed.payload.text === 'string') {
          texts.push(parsed.payload.text);
        }
      } catch {
        // Ignore malformed historical frame.
      }
    }
    afterSeq = page[page.length - 1]!.seq;
    if (page.length < 500) break;
  }
  const combined = texts.join('\n').trim();
  if (Buffer.byteLength(combined, 'utf8') <= TERMINAL_TEXT_BUDGET_BYTES) {
    return combined;
  }
  return combined.slice(-TERMINAL_TEXT_BUDGET_BYTES);
}

function extractRunErrorMessage(errorJson: string | null | undefined, terminal: string | null | undefined): string {
  if (errorJson) {
    try {
      const parsed = JSON.parse(errorJson) as { message?: unknown };
      if (typeof parsed.message === 'string' && parsed.message.length > 0) {
        return parsed.message;
      }
    } catch {
      // Fall through to terminal summary.
    }
  }
  return `Run finished with status: ${terminal ?? 'failed'}`;
}

function inferInboundAttachmentKind(filePath: string): ChannelInboundAttachment['kind'] {
  const ext = path.extname(filePath).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'].includes(ext)) return 'image';
  if (['.mp3', '.ogg', '.wav', '.m4a', '.flac', '.aac'].includes(ext)) return 'audio';
  if (['.mp4', '.mov', '.webm', '.mkv', '.avi'].includes(ext)) return 'video';
  return 'document';
}

/**
 * Host-owned Gateway service.
 *
 * Owns subprocess supervision, config assembly from `config.toml` / `secrets.json`,
 * allowlist checks, session/thread resolution, command handling, inbound dispatch,
 * outbound forwarding, and the `HostGatewayControlApiV1` surface.
 */
export class HostGatewayService implements HostGatewayControlApiV1 {
  readonly #supervisor: GatewayProcessSupervisor;
  readonly #sessionStates = new Map<string, GatewaySessionState>();
  readonly #channelStatuses = new Map<string, GatewayChannelStatus>();
  readonly #pendingRpcs = new Map<string, PendingRpc>();
  readonly #activeInboundRuns = new Map<string, ActiveInboundRun>();
  readonly #sessionRouteHints = new Map<string, { platform: string; platformChatId: string }>();
  #reloadDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  #startInFlight: Promise<GatewayStartResult> | null = null;

  constructor(private readonly options: HostGatewayServiceOptions) {
    this.#supervisor = new GatewayProcessSupervisor({
      ...(options.resolveGatewayPath ? { resolveEntryPath: options.resolveGatewayPath } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
      onMessage: (msg) => {
        void this.handleSubprocessMessage(msg).catch((err: unknown) => {
          this.options.logger?.error(
            'Gateway subprocess message handler failed',
            err instanceof Error ? err : new Error(String(err)),
            { type: msg.type },
          );
        });
      },
      onExit: () => {
        this.#rejectAllPendingRpcs(new Error('Gateway process exited'));
      },
    });
  }

  get supervisor(): GatewayProcessSupervisor {
    return this.#supervisor;
  }

  isRunning(): boolean {
    return this.#supervisor.isRunning();
  }

  isGatewaySession(sessionId: string): boolean {
    return this.#sessionStates.has(sessionId) || this.#sessionRouteHints.has(sessionId);
  }

  getSessionStates(): Map<string, GatewaySessionState> {
    return this.#sessionStates;
  }

  getSessionState(sessionId: string): GatewaySessionState | undefined {
    return this.#sessionStates.get(sessionId);
  }

  async getInitConfig(): Promise<GatewayInitConfig> {
    if (this.options.getInitConfig) {
      return await this.options.getInitConfig();
    }
    return buildGatewayInitConfigFromFiles(this.options.dataRoot, {
      ...(this.options.logger ? { logger: this.options.logger } : {}),
    });
  }

  async getConfigSummary(): Promise<GatewayConfigSummary> {
    const cfg = await this.getInitConfig();
    return {
      autoStart: cfg.autoStart,
      workingDirectory: prepareGatewayWorkspace(cfg),
      platforms: cfg.platforms.map((p) => ({
        platform: p.platform,
        enabled: p.enabled,
        hasCredentials: Object.keys(p.credentials).length > 0,
      })),
    };
  }

  async startIfAutoStartEnabled(): Promise<boolean> {
    const cfg = await this.getInitConfig();
    if (!cfg.autoStart) {
      this.options.logger?.info('Gateway auto-start disabled');
      return false;
    }
    if (cfg.platforms.length === 0) {
      this.options.logger?.info('Gateway auto-start skipped: no enabled platforms configured');
      return false;
    }
    const result = await this.startGateway({ wait: false });
    return result.ok;
  }

  async startGateway(options: GatewayStartOptions = {}): Promise<GatewayStartResult> {
    if (this.#startInFlight) {
      return this.#startInFlight;
    }
    const task = this.#startGatewayInternal(options).finally(() => {
      if (this.#startInFlight === task) {
        this.#startInFlight = null;
      }
    });
    this.#startInFlight = task;
    return task;
  }

  async #startGatewayInternal(options: GatewayStartOptions): Promise<GatewayStartResult> {
    const wait = options.wait ?? true;
    const timeoutMs = options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const config = await this.getInitConfig();

    if (this.#supervisor.isRunning()) {
      return {
        ok: true,
        ...(this.#supervisor.pid !== undefined ? { pid: this.#supervisor.pid } : {}),
        readyMs: 0,
      };
    }

    const t0 = Date.now();
    const child = this.#supervisor.start(config);

    if (!wait) {
      void this.#supervisor.waitForReady(child, timeoutMs)
        .then(() => {
          if (this.#supervisor.process === child && !child.killed) {
            child.send({ type: 'init', config });
          }
        })
        .catch((err) => {
          this.options.logger?.error(
            'Gateway background startup handshake failed',
            err instanceof Error ? err : new Error(String(err)),
          );
        });
      return {
        ok: true,
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
      };
    }

    let warning: string | undefined;
    let readyMs = 0;
    try {
      await this.#supervisor.waitForReady(child, timeoutMs);
      readyMs = Date.now() - t0;
      if (this.#supervisor.process === child && !child.killed) {
        child.send({ type: 'init', config });
      }
    } catch (err) {
      warning = err instanceof Error ? err.message : String(err);
      this.options.logger?.warn('Gateway start wait timed out or errored', { warning });
    }

    return {
      ok: true,
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
      ...(warning === undefined ? { readyMs } : { warning }),
    };
  }

  async stopGateway(): Promise<GatewayStopResult> {
    const t0 = Date.now();
    if (!this.#supervisor.isRunning()) {
      this.#sessionStates.clear();
      return { ok: true, stoppedMs: 0, alreadyStopped: true };
    }
    await this.#supervisor.stop();
    this.#sessionStates.clear();
    return { ok: true, stoppedMs: Date.now() - t0 };
  }

  async restartGateway(options: GatewayStartOptions = {}): Promise<GatewayRestartResult> {
    if (this.#supervisor.isRunning()) {
      await this.stopGateway();
    }
    return this.startGateway(options);
  }

  async reloadGateway(source: string = 'manual'): Promise<void> {
    if (this.#reloadDebounceTimer) {
      clearTimeout(this.#reloadDebounceTimer);
      this.#reloadDebounceTimer = null;
    }
    this.#sessionStates.clear();
    const config = await this.getInitConfig();
    await this.#supervisor.reload(config, source);
  }

  scheduleReloadOnConfigChange(source: string): void {
    if (this.#reloadDebounceTimer) clearTimeout(this.#reloadDebounceTimer);
    this.#reloadDebounceTimer = setTimeout(() => {
      this.#reloadDebounceTimer = null;
      if (!this.#supervisor.isRunning()) return;
      void this.reloadGateway(`config-changed:${source}`).catch((err) => {
        this.options.logger?.error(
          'Debounced gateway reload failed',
          err instanceof Error ? err : new Error(String(err)),
          { source },
        );
      });
    }, 500);
    this.#reloadDebounceTimer.unref?.();
  }

  async close(): Promise<void> {
    if (this.#reloadDebounceTimer) {
      clearTimeout(this.#reloadDebounceTimer);
      this.#reloadDebounceTimer = null;
    }
    this.#rejectAllPendingRpcs(new Error('Host gateway service shutting down'));
    await this.stopGateway();
  }

  async getGatewayStatus(): Promise<GatewayStatusResult> {
    const running = this.#supervisor.isRunning();
    const pid = running ? this.#supervisor.pid : undefined;
    const startedAt = running ? this.#supervisor.startedAt : undefined;
    const uptimeSec = running && startedAt !== undefined
      ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
      : undefined;

    let autoStart = false;
    try {
      const cfg = await this.getInitConfig();
      autoStart = cfg.autoStart;
    } catch {
      // Best effort.
    }

    let adapters: GatewayAdapterStatusSnapshot[] = [];
    if (running) {
      try {
        const rawStatus = await this.#requestStatus(2_000);
        if (Array.isArray(rawStatus.adapters)) {
          adapters = rawStatus.adapters as GatewayAdapterStatusSnapshot[];
        }
      } catch {
        // Subprocess may still be starting or busy.
      }
    }

    const entries = await this.listChannels();
    const channels = entries.map((c) => ({
      platform: c.platform,
      id: c.id,
      name: c.name,
      bound: c.bound,
    }));

    const sessions: GatewaySessionSnapshot[] = Array.from(this.#sessionStates.values()).map((s) => ({
      sessionId: s.sessionId,
      state: s.state,
      ...(s.workerId !== undefined ? { workerId: s.workerId } : {}),
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      ...(s.error !== undefined ? { error: s.error } : {}),
      ...(s.bridgeChannel !== undefined ? { bridgeChannel: s.bridgeChannel } : {}),
      ...(s.titleGenerated !== undefined ? { titleGenerated: s.titleGenerated } : {}),
    }));

    return {
      running,
      ...(pid !== undefined ? { pid } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(uptimeSec !== undefined ? { uptimeSec } : {}),
      channelCount: channels.length,
      channels,
      autoStart,
      adapters,
      sessions,
    };
  }

  async listChannels(platform?: string): Promise<readonly GatewayChannelListItem[]> {
    const [directoryRows, bindingRows] = await Promise.all([
      this.options.gatewayDirectoryApi.listGatewayChannels(platform),
      this.options.gatewayUserMapApi.listGatewayUserMappings(platform),
    ]);

    const bindingsByKey = new Map<string, GatewayUserMapping>();
    for (const row of bindingRows) {
      bindingsByKey.set(`${row.platform}:${row.platformChatId}`, row);
    }

    const out: GatewayChannelListItem[] = [];
    const seen = new Set<string>();

    for (const entry of directoryRows) {
      const key = `${entry.platform}:${entry.id}`;
      const binding = bindingsByKey.get(key);
      out.push({
        id: entry.id,
        platform: entry.platform,
        name: entry.name,
        ...(entry.guild !== undefined ? { guild: entry.guild } : {}),
        type: entry.type,
        source: 'directory',
        bound: binding !== undefined,
        ...(binding ? { lastActivityAt: binding.updatedAt } : {}),
      });
      seen.add(key);
    }

    for (const binding of bindingRows) {
      const key = `${binding.platform}:${binding.platformChatId}`;
      if (seen.has(key)) continue;
      out.push({
        id: binding.platformChatId,
        platform: binding.platform,
        name: binding.platformChatId,
        type: 'dm',
        source: 'binding',
        bound: true,
        lastActivityAt: binding.updatedAt,
      });
    }

    out.sort((a, b) => {
      if (a.platform !== b.platform) return a.platform.localeCompare(b.platform);
      if ((a.guild ?? '') !== (b.guild ?? '')) return (a.guild ?? '').localeCompare(b.guild ?? '');
      return a.name.localeCompare(b.name);
    });

    return out;
  }

  async getChannel(id: string): Promise<GatewayChannelInfo | null> {
    const entries = await this.listChannels();
    const match = entries.find((c) => c.id === id);
    if (!match) return null;

    const binding = await this.options.gatewayUserMapApi.findGatewayUserMapping(match.platform, match.id);
    if (!binding?.sessionId) {
      return { ...match };
    }

    let workingDirectory: string | undefined;
    let model: string | undefined;
    try {
      const local = await this.options.localSessionApi?.readLocalSession(binding.sessionId, {
        includeAllSessions: true,
      });
      workingDirectory = local?.workingDirectory || undefined;
      const session = await this.options.sessionApi.get(binding.sessionId, { includeAllSessions: true });
      model = session?.model || undefined;
    } catch {
      // Best effort session enrichment.
    }

    return {
      ...match,
      duyaSessionId: binding.sessionId,
      ...(workingDirectory ? { workingDirectory } : {}),
      ...(model ? { model } : {}),
    };
  }

  async listPlatforms(): Promise<readonly GatewayPlatformItem[]> {
    const statusMap = await this.#collectPlatformStatuses();
    const entries = await this.options.gatewayDirectoryApi.listGatewayChannels();
    for (const entry of entries) {
      if (!statusMap.has(entry.platform)) {
        statusMap.set(entry.platform, this.#defaultPlatformStatus(entry.platform));
      }
    }
    const initConfig = await this.getInitConfig().catch(() => null);
    if (initConfig) {
      for (const p of initConfig.platforms) {
        if (!statusMap.has(p.platform)) {
          statusMap.set(p.platform, this.#defaultPlatformStatus(p.platform));
        }
      }
    }

    return Array.from(statusMap.values())
      .map((s) => this.#toPlatformItem(s))
      .sort((a, b) => a.platform.localeCompare(b.platform));
  }

  async getPlatformStatus(platform: string): Promise<GatewayPlatformStatus> {
    const statusMap = await this.#collectPlatformStatuses();
    return statusMap.get(platform) ?? this.#defaultPlatformStatus(platform);
  }

  async listPlatformStatuses(): Promise<readonly GatewayPlatformStatus[]> {
    const statusMap = await this.#collectPlatformStatuses();
    const entries = await this.options.gatewayDirectoryApi.listGatewayChannels();
    for (const entry of entries) {
      if (!statusMap.has(entry.platform)) {
        statusMap.set(entry.platform, this.#defaultPlatformStatus(entry.platform));
      }
    }
    return Array.from(statusMap.values()).sort((a, b) => a.platform.localeCompare(b.platform));
  }

  async sendChannelMessage(input: GatewayChannelSendInput): Promise<GatewayChannelSendResult> {
    const text = input.text ?? '';
    const filePathRaw = input.filePath;
    if (!text && !filePathRaw) {
      throw new Error('text or filePath required');
    }
    const filePath = filePathRaw ? path.resolve(filePathRaw) : undefined;
    if (filePath && !fs.existsSync(filePath)) {
      const err = new Error(`Path not found: ${filePath}`);
      (err as Error & { code?: string }).code = 'path_not_found';
      throw err;
    }

    const target = await this.#resolveChannelTarget(input);
    const result = await this.sendDirectChannelMessage(target.platform, target.platformChatId, text, filePath);
    return {
      ok: result.ok,
      platform: target.platform,
      platformChatId: target.platformChatId,
      ...(result.platformMsgId !== undefined ? { platformMsgId: result.platformMsgId } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
  }

  async sendDirectChannelMessage(
    platform: string,
    platformChatId: string,
    text: string,
    filePath?: string,
  ): Promise<{ ok: boolean; error?: string; platformMsgId?: string }> {
    if (!this.#supervisor.isRunning()) {
      throw new Error('Gateway not running');
    }
    const id = `send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const response = (await this.#sendRpc(
      id,
      {
        type: 'gateway:send',
        id,
        platform,
        platformChatId,
        text,
        ...(filePath ? { filePath } : {}),
      },
      SEND_REQUEST_TIMEOUT_MS,
      'Gateway channel send request timeout',
    )) as { ok: boolean; error?: string; platformMsgId?: string };
    return response;
  }

  /**
   * Deliver an agent `SendMessage` (`channel:deliver`) call for a gateway session.
   * Marks the active inbound run as having sent an explicit reply so settlement does
   * not duplicate the assistant's text as a fallback reply.
   */
  async deliverAgentChannelMessage(input: {
    sessionId: string;
    runId?: string;
    channelAddress: string;
    outbound: { content?: string; url?: string; caption?: string };
  }): Promise<{ success: boolean; reason?: string; platformMsgId?: string }> {
    const sep = input.channelAddress.indexOf(':');
    if (sep <= 0 || sep === input.channelAddress.length - 1) {
      return { success: false, reason: `invalid_channel_address: ${input.channelAddress}` };
    }
    const platform = input.channelAddress.slice(0, sep);
    const platformChatId = input.channelAddress.slice(sep + 1);
    let filePath: string | undefined;
    if (input.outbound.url) {
      filePath = input.outbound.url.startsWith('file://')
        ? decodeURIComponent(new URL(input.outbound.url).pathname)
        : input.outbound.url;
    }
    const text = input.outbound.caption ?? input.outbound.content ?? '';
    const res = await this.sendDirectChannelMessage(platform, platformChatId, text, filePath);
    if (res.ok && input.runId) {
      const tracked = this.#activeInboundRuns.get(input.runId);
      if (tracked && tracked.sessionId === input.sessionId) {
        tracked.deliveredViaSendMessage = true;
      }
    }
    return {
      success: res.ok,
      ...(res.error ? { reason: res.error } : {}),
      ...(res.platformMsgId ? { platformMsgId: res.platformMsgId } : {}),
    };
  }

  async forwardOutboundEvent(sessionId: string, event: Record<string, unknown>): Promise<void> {
    if (!this.#supervisor.isRunning()) {
      this.options.logger?.warn('Cannot forward outbound event: gateway not running', { sessionId });
      return;
    }

    const hint = this.#sessionRouteHints.get(sessionId);
    const state = this.#sessionStates.get(sessionId);
    let platform = state?.bridgeChannel ?? hint?.platform;
    let platformChatId = hint?.platformChatId;

    if (!platform || !platformChatId) {
      try {
        const mapping = await this.options.gatewayUserMapApi.findGatewayUserMappingBySession(sessionId);
        platform = platform ?? mapping?.platform;
        platformChatId = platformChatId ?? mapping?.platformChatId;
      } catch {
        // Best effort lookup.
      }
    }

    this.#supervisor.send({
      type: 'gateway:outbound',
      sessionId,
      platform,
      platformChatId,
      event,
    });

    const eventType = typeof event.type === 'string' ? event.type : undefined;
    if ((eventType === 'chat:done' || eventType === 'chat:error') && platform && platformChatId) {
      this.#supervisor.send({
        type: 'gateway:agent_busy',
        platform,
        platformChatId,
        busy: false,
        ok: eventType !== 'chat:error',
      });
    }
  }

  /**
   * Called by `local-host.ts` (`onRunSettled`) when a Host-executed run finishes.
   * Forfalls back to forwarding final assistant text when the run did not invoke
   * `SendMessage`, and clears the IM chat's `agent_busy` state.
   */
  async onRunSettled(runId: string): Promise<void> {
    const tracked = this.#activeInboundRuns.get(runId);
    if (!tracked) return;
    this.#activeInboundRuns.delete(runId);

    const runRow = this.options.runs?.getRun(runId) ?? null;
    const ok = runRow === null || runRow.terminal === 'completed';

    if (!tracked.deliveredViaSendMessage && this.#supervisor.isRunning()) {
      if (ok && this.options.runs) {
        const finalContent = extractTerminalRunAssistantText(this.options.runs, runId);
        if (finalContent) {
          this.#supervisor.send({
            type: 'gateway:outbound',
            sessionId: tracked.sessionId,
            platform: tracked.platform,
            platformChatId: tracked.platformChatId,
            event: { type: 'chat:done', sessionId: tracked.sessionId, finalContent },
          });
        }
      } else if (!ok) {
        const message = extractRunErrorMessage(runRow?.error_json, runRow?.terminal);
        this.#supervisor.send({
          type: 'gateway:outbound',
          sessionId: tracked.sessionId,
          platform: tracked.platform,
          platformChatId: tracked.platformChatId,
          event: { type: 'chat:error', sessionId: tracked.sessionId, message },
        });
      }
    }

    if (this.#supervisor.isRunning()) {
      this.#supervisor.send({
        type: 'gateway:agent_busy',
        platform: tracked.platform,
        platformChatId: tracked.platformChatId,
        busy: false,
        ok,
      });
    }

    const sessionState = this.#sessionStates.get(tracked.sessionId);
    if (sessionState) {
      sessionState.state = ok ? 'idle' : 'error';
      sessionState.lastActivityAt = Date.now();
    }
  }

  async beginFeishuQr(domain?: string): Promise<GatewayFeishuQrBeginResult> {
    if (!this.#supervisor.isRunning()) {
      return { success: false, error: 'Gateway not running' };
    }
    const id = `feishu-qr-begin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      const value = (await this.#sendRpc(
        id,
        { type: 'gateway:feishu:qr:begin', id, domain: domain || 'feishu' },
        QR_BEGIN_TIMEOUT_MS,
        'Gateway QR begin timeout',
      )) as { result?: Record<string, unknown>; error?: string };
      if (value.error) return { success: false, error: value.error };
      if (value.result) return { success: true, ...(value.result as Omit<GatewayFeishuQrBeginResult, 'success'>) };
      return { success: false, error: 'Unknown error' };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async pollFeishuQr(begin: GatewayFeishuQrPollInput, domain?: string): Promise<GatewayFeishuQrPollResult> {
    if (!this.#supervisor.isRunning()) {
      return { success: false, error: 'Gateway not running' };
    }
    const id = `feishu-qr-poll-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      const value = (await this.#sendRpc(
        id,
        { type: 'gateway:feishu:qr:poll', id, begin, domain: domain || 'feishu' },
        QR_POLL_TIMEOUT_MS,
        'Gateway QR poll timeout',
      )) as { result?: Record<string, unknown>; error?: string };
      if (value.error) return { success: false, error: value.error };
      if (value.result) return { success: true, ...(value.result as Omit<GatewayFeishuQrPollResult, 'success'>) };
      return { success: false, error: 'Unknown error' };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  updateChannelStatus(platform: string, status: GatewayChannelStatus): void {
    this.#channelStatuses.set(platform, status);
  }

  async resolveOrCreateGatewaySession(
    platform: string,
    platformChatId: string,
    platformUserId: string,
  ): Promise<string> {
    const existing = await this.options.gatewayUserMapApi.findGatewayUserMapping(platform, platformChatId);
    if (existing?.sessionId) {
      this.#sessionRouteHints.set(existing.sessionId, { platform, platformChatId });
      this.#createOrTouchSessionState(existing.sessionId, platform);
      return existing.sessionId;
    }

    const sessionId = `gw-${platform}-${platformChatId}`;
    this.#createOrTouchSessionState(sessionId, platform);
    this.#sessionRouteHints.set(sessionId, { platform, platformChatId });

    const initConfig = await this.getInitConfig();
    const workingDirectory = prepareGatewayWorkspace(initConfig);
    const now = Date.now();
    const title = `${platform} ${new Date().toLocaleString()}`;

    await this.options.gatewayThreadApi.ensureGatewayThread({ sessionId, title, now });
    await this.#upsertGatewaySessionRecord(sessionId, title, workingDirectory, platform);
    await this.options.gatewayUserMapApi.upsertGatewayUserMapping({
      platform,
      platformUserId,
      platformChatId,
      sessionId,
    });

    return sessionId;
  }

  async handleSubprocessMessage(msg: Record<string, unknown>): Promise<void> {
    const type = typeof msg.type === 'string' ? msg.type : undefined;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;

    switch (type) {
      case 'log': {
        const level = typeof msg.level === 'string' ? msg.level : 'info';
        const message = typeof msg.message === 'string' ? msg.message : '';
        if (level === 'error') {
          this.options.logger?.error(`[gateway] ${message}`);
        } else {
          this.options.logger?.debug(`[gateway] ${message}`);
        }
        break;
      }

      case 'gateway:ready':
        this.options.logger?.info('Gateway subprocess ready');
        break;

      case 'gateway:init:complete':
        this.options.logger?.info('Gateway init complete', {
          success: msg.success,
          ...(msg.error ? { error: msg.error } : {}),
        });
        break;

      case 'gateway:error':
        this.options.logger?.error('Gateway subprocess error', new Error(String(msg.error ?? 'Unknown error')));
        break;

      case 'db:request': {
        const rawAction = msg.action;
        let action = '';
        let payload: unknown;
        let actionId = typeof msg.id === 'string' ? msg.id : '';

        if (typeof rawAction === 'string') {
          action = rawAction;
          payload = msg.payload;
        } else if (rawAction && typeof rawAction === 'object') {
          const wrapped = rawAction as { action?: unknown; type?: unknown; payload?: unknown; id?: unknown };
          action = typeof wrapped.action === 'string'
            ? wrapped.action
            : typeof wrapped.type === 'string'
              ? wrapped.type
              : '';
          payload = wrapped.payload;
          if (typeof wrapped.id === 'string') actionId = wrapped.id;
        }

        if (!action) {
          this.#supervisor.send({
            type: 'db:response',
            id: actionId,
            success: false,
            error: 'Missing action field in db:request',
          });
          break;
        }

        const result = await this.#dispatchGatewayDbAction(
          action,
          (payload && typeof payload === 'object' && !Array.isArray(payload))
            ? (payload as Record<string, unknown>)
            : undefined,
        );
        this.#supervisor.send({
          type: 'db:response',
          id: actionId,
          success: !result.error,
          ...result,
        });
        break;
      }

      case 'bridge:session_created':
        if (sessionId) {
          const channel = typeof msg.platform === 'string'
            ? msg.platform
            : typeof msg.channel === 'string'
              ? msg.channel
              : 'unknown';
          this.#createOrTouchSessionState(sessionId, channel);
        }
        break;

      case 'bridge:session_closed':
        if (sessionId) this.#sessionStates.delete(sessionId);
        break;

      case 'bridge:message':
      case 'bridge:inbound': {
        if (sessionId) {
          const st = this.#sessionStates.get(sessionId);
          if (st) {
            st.lastActivityAt = Date.now();
            if (type === 'bridge:inbound') st.state = 'running';
          }
        }
        if (msg.data && typeof msg.data === 'object') {
          const data = msg.data as Record<string, unknown>;
          if (data.action === 'create_session' && sessionId) {
            this.#createOrTouchSessionState(
              sessionId,
              typeof msg.platform === 'string' ? msg.platform : 'unknown',
            );
          } else if (data.action === 'reset_session' && sessionId) {
            this.#resetSessionState(sessionId);
          }
        }
        break;
      }

      case 'gateway:inbound': {
        await this.#handleInboundMessage(msg);
        break;
      }

      case 'gateway:reaction': {
        await this.#handleReactionMessage(msg);
        break;
      }

      case 'gateway:getStatus:response':
        this.#resolvePendingRpc(msg.id, msg.status);
        break;

      case 'gateway:send:response':
        this.#resolvePendingRpc(msg.id, {
          ok: msg.ok === true,
          ...(typeof msg.error === 'string' ? { error: msg.error } : {}),
          ...(typeof msg.platformMsgId === 'string' ? { platformMsgId: msg.platformMsgId } : {}),
        });
        break;

      case 'gateway:feishu:qr:begin:response':
      case 'gateway:feishu:qr:poll:response':
        this.#resolvePendingRpc(msg.id, {
          result: msg.result && typeof msg.result === 'object' ? (msg.result as Record<string, unknown>) : undefined,
          ...(typeof msg.error === 'string' ? { error: msg.error } : {}),
        });
        break;

      case 'bridge:error': {
        const message = typeof msg.message === 'string' ? msg.message : 'Unknown gateway error';
        this.options.logger?.error(`Gateway bridge error: ${message}`);
        if (
          message.includes('authentication') ||
          message.includes('token expired') ||
          message.includes('Invalid token')
        ) {
          this.options.logger?.warn('Gateway authentication failure detected, reloading gateway');
          void this.reloadGateway('auth-failure').catch(() => {
            // Logged in reloadGateway().
          });
        }
        break;
      }

      default:
        this.options.logger?.debug('Unhandled gateway message type', { type, sessionId });
        break;
    }
  }

  async #handleInboundMessage(msg: Record<string, unknown>): Promise<void> {
    const id = typeof msg.id === 'string' ? msg.id : undefined;
    const kind = msg.kind === 'command' ? 'command' : 'message';
    const prompt = typeof msg.prompt === 'string' ? msg.prompt : '';
    const platform = typeof msg.platform === 'string' ? msg.platform : '';
    const platformUserId = typeof msg.platformUserId === 'string' ? msg.platformUserId : '';
    const platformMsgId = typeof msg.platformMsgId === 'string' ? msg.platformMsgId : '';
    const platformChatId = typeof msg.platformChatId === 'string' ? msg.platformChatId : '';
    const command = typeof msg.command === 'string' ? msg.command : undefined;
    const args = Array.isArray(msg.args) ? msg.args.filter((a): a is string => typeof a === 'string') : [];
    const options = msg.options && typeof msg.options === 'object' && !Array.isArray(msg.options)
      ? (msg.options as Record<string, unknown>)
      : {};

    const replyAuthorized = (authorized: boolean): void => {
      if (id) {
        this.#supervisor.send({ type: 'gateway:inbound:response', id, authorized });
      }
    };

    const allowed = await this.options.gatewayAllowlistApi.isGatewayUserAllowed(platform, platformUserId);
    if (!allowed) {
      this.options.logger?.info('Gateway inbound rejected by allowlist', { platform, platformChatId });
      replyAuthorized(false);
      return;
    }

    if (kind === 'command' && command) {
      replyAuthorized(true);
      void this.#handleGatewayCommand(command, args, platform, platformChatId);
      return;
    }

    let resolvedSessionId: string;
    try {
      resolvedSessionId = await this.resolveOrCreateGatewaySession(platform, platformChatId, platformUserId);
    } catch (err) {
      this.options.logger?.error(
        'Failed to resolve gateway session for inbound message',
        err instanceof Error ? err : new Error(String(err)),
        { platform, platformChatId },
      );
      replyAuthorized(false);
      return;
    }

    if (this.options.isExecutionReady && !this.options.isExecutionReady()) {
      this.options.logger?.error('Execution backend not ready; cannot dispatch gateway inbound', undefined, {
        sessionId: resolvedSessionId,
      });
      replyAuthorized(true);
      return;
    }

    replyAuthorized(true);

    void this.#maybeUpdateSessionTitle(resolvedSessionId, prompt, platform);

    const initConfig = await this.getInitConfig();
    const workingDirectory = prepareGatewayWorkspace(initConfig);

    try {
      await this.#syncSessionMeta(resolvedSessionId, {
        working_directory: workingDirectory,
        permission_profile: GATEWAY_PERMISSION_PROFILE,
      });
    } catch (err) {
      this.options.logger?.warn('Failed to sync gateway session metadata', {
        sessionId: resolvedSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    this.#supervisor.send({ type: 'gateway:agent_busy', platform, platformChatId, busy: true });

    if (this.options.dispatchInbound) {
      try {
        await this.options.dispatchInbound({
          sessionId: resolvedSessionId,
          prompt,
          platform,
          platformChatId,
          platformUserId,
          platformMsgId,
          workingDirectory,
          options,
        });
      } catch (err) {
        this.options.logger?.error(
          'Custom inbound dispatch failed',
          err instanceof Error ? err : new Error(String(err)),
          { sessionId: resolvedSessionId },
        );
        this.#supervisor.send({ type: 'gateway:agent_busy', platform, platformChatId, busy: false, ok: false });
      }
      return;
    }

    await this.#dispatchInboundToHostRunExecution({
      sessionId: resolvedSessionId,
      prompt,
      platform,
      platformChatId,
      platformUserId,
      platformMsgId,
      workingDirectory,
      options,
    });
  }

  async #dispatchInboundToHostRunExecution(ctx: GatewayInboundDispatchContext): Promise<void> {
    if (!this.options.runExecution) {
      this.options.logger?.error('No runExecution backend configured for Host gateway inbound', undefined, {
        sessionId: ctx.sessionId,
      });
      this.#supervisor.send({
        type: 'gateway:agent_busy',
        platform: ctx.platform,
        platformChatId: ctx.platformChatId,
        busy: false,
        ok: false,
      });
      return;
    }

    const attachmentNotes: string[] = [];
    const persistedAttachments = this.#persistInboundAttachments(ctx.sessionId, ctx.platform, ctx.options.attachments);
    for (const att of persistedAttachments) {
      attachmentNotes.push(`[attachment: ${att.name} path=${att.path}]`);
    }

    const routedProfile = typeof ctx.options.profile === 'string' && ctx.options.profile
      ? ctx.options.profile
      : 'gateway';
    const effort = typeof ctx.options.effort === 'string' && ctx.options.effort
      ? ctx.options.effort
      : 'off';

    const promptBody = attachmentNotes.length > 0
      ? `${ctx.prompt}\n${attachmentNotes.join('\n')}`
      : ctx.prompt;
    const channelPrompt =
      `[channel_inbound] An external message arrived from ${ctx.platform}:${ctx.platformChatId} ` +
      `(sender: ${ctx.platformUserId || 'unknown'}).\n` +
      `Reply via SendMessage with channel=${JSON.stringify(`${ctx.platform}:${ctx.platformChatId}`)} ` +
      `or respond concisely in your final assistant message.\n\n${promptBody}`;

    const sessionState = this.#sessionStates.get(ctx.sessionId);
    if (sessionState) {
      sessionState.state = 'running';
      sessionState.lastActivityAt = Date.now();
    }

    const result = await this.options.runExecution.startAgentRun({
      sessionId: ctx.sessionId,
      prompt: channelPrompt,
      workingDirectory: ctx.workingDirectory,
      agentProfileId: routedProfile,
      effort,
      origin: 'background',
      options: {
        ...ctx.options,
        platform: ctx.platform,
        platformMsgId: ctx.platformMsgId,
        platformChatId: ctx.platformChatId,
        agentProfileId: routedProfile,
        effort,
      },
    });

    if (!result.accepted) {
      this.options.logger?.error('Host failed to start gateway inbound run', undefined, {
        sessionId: ctx.sessionId,
        stage: result.stage,
        reason: result.reason,
      });
      if (sessionState) sessionState.state = 'error';
      this.#supervisor.send({
        type: 'gateway:agent_busy',
        platform: ctx.platform,
        platformChatId: ctx.platformChatId,
        busy: false,
        ok: false,
      });
      return;
    }

    this.#activeInboundRuns.set(result.runId, {
      runId: result.runId,
      sessionId: ctx.sessionId,
      platform: ctx.platform,
      platformChatId: ctx.platformChatId,
      deliveredViaSendMessage: false,
    });
  }

  async #handleReactionMessage(msg: Record<string, unknown>): Promise<void> {
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    const platform = typeof msg.platform === 'string' ? msg.platform : '';
    const platformChatId = typeof msg.platformChatId === 'string' ? msg.platformChatId : '';
    const platformMsgId = typeof msg.platformMsgId === 'string' ? msg.platformMsgId : '';
    const emoji = typeof msg.emoji === 'string' ? msg.emoji : '';
    const userId = typeof msg.userId === 'string' ? msg.userId : '';
    if (!sessionId || !platform || !platformChatId) return;

    const envelope: ChannelInboundEnvelope = {
      address: { platform: platform as ChannelInboundEnvelope['address']['platform'], chat: platformChatId },
      sender: userId,
      text: '',
      reaction: { emoji, messageQuote: platformMsgId },
    };

    if (this.options.dispatchReaction) {
      await this.options.dispatchReaction(sessionId, envelope);
      return;
    }

    if (this.options.runExecution) {
      const initConfig = await this.getInitConfig();
      const workingDirectory = prepareGatewayWorkspace(initConfig);
      await this.options.runExecution.startAgentRun({
        sessionId,
        prompt: `[channel_reaction] ${userId || 'user'} reacted with ${emoji} to message ${platformMsgId} on ${platform}:${platformChatId}.`,
        workingDirectory,
        origin: 'background',
      });
    }
  }

  async #handleGatewayCommand(
    command: string,
    _args: string[],
    platform: string,
    platformChatId: string,
  ): Promise<void> {
    const reply = (text: string): void => {
      void this.sendDirectChannelMessage(platform, platformChatId, text).catch((err) => {
        this.options.logger?.warn('Gateway command reply failed', {
          command,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };

    try {
      switch (command) {
        case 'help':
          reply(GATEWAY_HELP_TEXT);
          return;

        case 'new':
        case 'reset':
        case 'clear': {
          const newSessionId = await this.#resetSessionForChat(platform, platformChatId);
          reply(`✨ Session reset! Starting fresh.\n\nSession: \`${newSessionId}\``);
          return;
        }

        case 'stop': {
          const mapping = await this.options.gatewayUserMapApi.findGatewayUserMapping(platform, platformChatId);
          const sessionId = mapping?.sessionId;
          if (sessionId) {
            if (this.options.interruptSession) {
              await this.options.interruptSession(sessionId, 'stopped by /stop gateway command');
            } else if (this.options.runExecution) {
              const attempt = this.options.runExecution.currentSessionAttempt(sessionId);
              if (attempt) {
                await this.options.runExecution.cancelAgentRun(
                  attempt.runId as RunId,
                  'stopped by /stop gateway command',
                );
              }
            }
            reply(`⏹ Stopped the current run for session \`${sessionId}\`.`);
          } else {
            reply('⏹ No active session to stop.');
          }
          return;
        }

        case 'status': {
          const mapping = await this.options.gatewayUserMapApi.findGatewayUserMapping(platform, platformChatId);
          const lines = [
            '*Session Status*',
            '',
            `Platform: ${platform}`,
            `Chat ID: \`${platformChatId}\``,
            `Session: \`${mapping?.sessionId ?? '(no active session)'}\``,
            `Running: ${this.#supervisor.isRunning() ? 'Yes' : 'No'}`,
          ];
          reply(lines.join('\n'));
          return;
        }

        default:
          reply(`🚧 \`/${command}\` is not enabled in this build.`);
      }
    } catch (err) {
      reply(`Command failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async #resetSessionForChat(platform: string, platformChatId: string): Promise<string> {
    const previous = await this.options.gatewayUserMapApi.findGatewayUserMapping(platform, platformChatId);
    if (previous?.sessionId) {
      this.#resetSessionState(previous.sessionId);
    }

    const sessionId = `gw-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    this.#createOrTouchSessionState(sessionId, platform);
    this.#sessionRouteHints.set(sessionId, { platform, platformChatId });

    const initConfig = await this.getInitConfig();
    const workingDirectory = prepareGatewayWorkspace(initConfig);
    const now = Date.now();
    const title = `${platform} Reset ${new Date().toLocaleString()}`;

    await this.options.gatewayThreadApi.resetGatewayThread({ sessionId, title, now });
    await this.#upsertGatewaySessionRecord(sessionId, title, workingDirectory, platform);
    await this.options.gatewayUserMapApi.upsertGatewayUserMapping({
      platform,
      platformUserId: previous?.platformUserId ?? '',
      platformChatId,
      sessionId,
    });

    return sessionId;
  }

  async #maybeUpdateSessionTitle(sessionId: string, prompt: string, platform: string): Promise<void> {
    try {
      const currentTitle = await this.options.gatewayThreadApi.getGatewayThreadTitle(sessionId);
      if (currentTitle !== null && !isFallbackGatewayTitle(currentTitle, platform)) {
        const st = this.#sessionStates.get(sessionId);
        if (st) st.titleGenerated = true;
        return;
      }

      const title = generateGatewaySessionTitle(prompt, platform);
      const now = Date.now();
      await this.options.gatewayThreadApi.setGatewayThreadTitle({ sessionId, title, now });
      await this.#syncSessionMeta(sessionId, { title });

      const st = this.#sessionStates.get(sessionId);
      if (st) st.titleGenerated = true;
    } catch (err) {
      this.options.logger?.warn('Failed to update gateway session title', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async #upsertGatewaySessionRecord(
    sessionId: string,
    title: string,
    workingDirectory: string,
    platform: string,
  ): Promise<HostSessionRecord> {
    const workspace = workingDirectory.trim() && this.options.workspaceApi
      ? await this.options.workspaceApi.registerLocalDirectory(workingDirectory)
      : undefined;
    const existing = await this.options.sessionApi.get(sessionId, { includeAllSessions: true });
    if (existing) {
      const res = await this.options.sessionApi.update(sessionId, undefined, {
        ...(workspace ? { workspace } : { workspace: { state: 'legacy_unbound' } }),
        permissionMode: GATEWAY_PERMISSION_PROFILE,
      });
      if (res.updated) return res.session;
    }
    return this.options.sessionApi.create({
      id: sessionId,
      ...(workspace
        ? {
            workspaceId: workspace.workspaceId,
            workspaceRootId: workspace.rootId,
            workspaceRelativePath: workspace.relativePath,
          }
        : {}),
      title,
      projectName: '',
      status: 'active',
      mode: 'chat',
      permissionMode: GATEWAY_PERMISSION_PROFILE,
      providerId: 'env',
      extensions: {
        system_prompt: '',
        source: 'gateway',
        gateway_platform: platform,
      },
    });
  }

  async #syncSessionMeta(
    sessionId: string,
    updates: { working_directory?: string; permission_profile?: string; title?: string },
  ): Promise<void> {
    const existing = await this.options.sessionApi.get(sessionId, { includeAllSessions: true });
    if (!existing) return;

    const workspace = updates.working_directory !== undefined && updates.working_directory.trim() && this.options.workspaceApi
      ? await this.options.workspaceApi.registerLocalDirectory(updates.working_directory)
      : updates.working_directory !== undefined
        ? ({ state: 'legacy_unbound' } as const)
        : undefined;

    const patch: HostSessionPatch = {
      ...(updates.title !== undefined ? { title: updates.title } : {}),
      ...(updates.permission_profile !== undefined
        ? { permissionMode: updates.permission_profile as NonNullable<HostSessionPatch['permissionMode']> }
        : {}),
      ...(workspace !== undefined ? { workspace } : {}),
    };
    if (Object.keys(patch).length === 0) return;

    const updated = await this.options.sessionApi.update(sessionId, existing.updatedAt, patch);
    if (!updated.updated && updated.reason === 'conflict') {
      const latest = await this.options.sessionApi.get(sessionId, { includeAllSessions: true });
      if (latest) {
        await this.options.sessionApi.update(sessionId, latest.updatedAt, patch);
      }
    }
  }

  #persistInboundAttachments(
    sessionId: string,
    platform: string,
    rawRefs: unknown,
  ): ChannelInboundAttachment[] {
    if (!Array.isArray(rawRefs) || !this.options.attachmentsRoot) return [];
    const owner = sessionId.replace(/[^\w.-]+/g, '_');
    const dir = path.join(this.options.attachmentsRoot, 'gateway-inbound', owner, platform);
    fs.mkdirSync(dir, { recursive: true });

    const out: ChannelInboundAttachment[] = [];
    for (const raw of rawRefs) {
      if (!raw || typeof raw !== 'object') continue;
      const ref = raw as { name?: unknown; path?: unknown };
      if (typeof ref.path !== 'string' || !ref.path || !fs.existsSync(ref.path)) continue;
      const safeName = (typeof ref.name === 'string' && ref.name ? path.basename(ref.name) : path.basename(ref.path))
        .replace(/[^\w.-]+/g, '_');
      const dest = path.join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`);
      try {
        const stat = fs.statSync(ref.path);
        fs.copyFileSync(ref.path, dest);
        out.push({
          kind: inferInboundAttachmentKind(dest),
          name: safeName,
          mimeType: 'application/octet-stream',
          size: stat.size,
          path: dest,
        });
      } catch {
        // Skip failed attachment copies rather than aborting inbound turn.
      }
    }
    return out;
  }

  async #dispatchGatewayDbAction(
    action: string,
    payload: Record<string, unknown> | undefined,
  ): Promise<{ result?: unknown; error?: string }> {
    try {
      if (action === 'gateway_user:getMapping') {
        const platform = payload?.platform;
        const platformChatId = payload?.platformChatId;
        if (typeof platform !== 'string' || typeof platformChatId !== 'string') {
          return { error: 'Missing required fields' };
        }
        const mapping = await this.options.gatewayUserMapApi.findGatewayUserMapping(platform, platformChatId);
        return { result: mapping?.sessionId };
      }

      if (action === 'gateway_user:createMapping') {
        const sessionId = payload?.session_id ?? payload?.sessionId;
        const platform = payload?.platform;
        const platformUserId = payload?.platform_user_id ?? payload?.platformUserId;
        const platformChatId = payload?.platform_chat_id ?? payload?.platformChatId;
        if (
          typeof sessionId !== 'string' || !sessionId ||
          typeof platform !== 'string' || !platform ||
          typeof platformChatId !== 'string' || !platformChatId ||
          (platformUserId !== undefined && typeof platformUserId !== 'string')
        ) {
          return { error: 'Missing required fields' };
        }
        await this.options.gatewayUserMapApi.upsertGatewayUserMapping({
          sessionId,
          platform,
          platformChatId,
          platformUserId: platformUserId ?? '',
        });
        return { result: 'ok' };
      }

      if (action === 'gateway_user:getChatForSession') {
        const sessionId = payload?.session_id;
        if (typeof sessionId !== 'string' || !sessionId) return { error: 'Missing session_id' };
        const mapping = await this.options.gatewayUserMapApi.findGatewayUserMappingBySession(sessionId);
        return {
          result: mapping
            ? JSON.stringify({ platform: mapping.platform, platform_chat_id: mapping.platformChatId })
            : undefined,
        };
      }

      if (action === 'gateway_user:appendMirror') {
        const sessionId = payload?.session_id;
        const content = payload?.content;
        const role = payload?.role;
        if (
          typeof sessionId !== 'string' || !sessionId ||
          typeof content !== 'string' || !content ||
          (role !== undefined && typeof role !== 'string')
        ) {
          return { error: 'Missing session_id or content' };
        }
        const res = await this.options.gatewayMessageMirrorApi.appendGatewayMessageMirror({
          sessionId,
          content,
          role: typeof role === 'string' && role ? role : 'assistant',
        });
        return { result: JSON.stringify(res) };
      }

      if (action === 'platform:save_config') {
        if (!payload) return { error: 'No payload' };
        const pairs = [
          ['token', 'bridge_token'],
          ['appId', 'bridge_app_id'],
          ['appSecret', 'bridge_app_secret'],
        ] as const;
        for (const [field, key] of pairs) {
          if (payload[field] !== undefined) {
            await this.options.settingsApi.setSetting(key, JSON.stringify(payload[field]));
          }
        }
        return { result: 'ok' };
      }

      if (action === 'platform:get_config') {
        const values = await this.options.settingsApi.getSettings();
        return {
          result: JSON.stringify({
            token: parseSettingValue(values.bridge_token),
            appId: parseSettingValue(values.bridge_app_id),
            appSecret: parseSettingValue(values.bridge_app_secret),
          }),
        };
      }

      if (action === 'settings:get' || action === 'settings:getJson') {
        const key = payload?.key;
        if (typeof key !== 'string' || !key) return { error: 'Missing key' };
        const raw = await this.options.settingsApi.getSetting(key);
        return { result: parseSettingValue(raw ?? undefined) };
      }

      return { error: `Unknown action: ${action}` };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  #createOrTouchSessionState(sessionId: string, channel: string): void {
    const existing = this.#sessionStates.get(sessionId);
    if (existing && existing.state !== 'terminating' && existing.state !== 'error') {
      existing.bridgeChannel = channel;
      existing.lastActivityAt = Date.now();
      return;
    }
    this.#sessionStates.set(sessionId, {
      sessionId,
      state: 'starting',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      bridgeChannel: channel,
      titleGenerated: false,
    });
  }

  #resetSessionState(sessionId: string): void {
    const existing = this.#sessionStates.get(sessionId);
    if (existing) existing.state = 'terminating';
    this.#sessionStates.delete(sessionId);
    void this.options.gatewayThreadApi.touchGatewayThread(sessionId, Date.now()).catch(() => {
      // Best effort cleanup.
    });
  }

  async #resolveChannelTarget(
    input: GatewayChannelSendInput,
  ): Promise<{ platform: string; platformChatId: string }> {
    if (input.platform && input.chatId) {
      return { platform: input.platform, platformChatId: input.chatId };
    }
    const channelId = input.channelId;
    if (!channelId) {
      throw new Error('channelId (or platform + chatId) required');
    }
    const entries = await this.listChannels();
    const match = entries.find((c) => c.id === channelId || `${c.platform}:${c.id}` === channelId);
    if (match) {
      return { platform: match.platform, platformChatId: match.id };
    }
    const sep = channelId.indexOf(':');
    if (sep <= 0 || sep === channelId.length - 1) {
      throw new Error(`Cannot resolve channel id: ${channelId}`);
    }
    return {
      platform: channelId.slice(0, sep),
      platformChatId: channelId.slice(sep + 1),
    };
  }

  async #collectPlatformStatuses(): Promise<Map<string, GatewayPlatformStatus>> {
    const map = new Map<string, GatewayPlatformStatus>();
    for (const [platform, status] of this.#channelStatuses) {
      map.set(platform, {
        platform,
        enabled: true,
        connected: status.connected,
        totalMessages: status.totalMessages,
        ...(status.lastConnectedAt !== undefined ? { lastConnectedAt: status.lastConnectedAt } : {}),
        ...(status.lastErrorAt !== undefined ? { lastErrorAt: status.lastErrorAt } : {}),
        ...(status.lastError !== undefined ? { lastError: status.lastError } : {}),
        running: status.running,
        streaming: status.streaming,
        toolProgress: status.toolProgress,
        showReasoning: status.showReasoning,
      });
    }

    if (this.#supervisor.isRunning()) {
      try {
        const raw = await this.#requestStatus(2_000);
        if (Array.isArray(raw.adapters)) {
          for (const rawAdapter of raw.adapters) {
            if (!rawAdapter || typeof rawAdapter !== 'object') continue;
            const a = rawAdapter as GatewayAdapterStatusSnapshot;
            const existing = map.get(a.platform) ?? this.#defaultPlatformStatus(a.platform);
            map.set(a.platform, {
              ...existing,
              enabled: true,
              running: a.running,
              connected: a.health?.connected ?? a.running,
              totalMessages: a.health?.messageCount ?? existing.totalMessages,
              ...(a.health?.lastConnectedAt !== undefined ? { lastConnectedAt: a.health.lastConnectedAt } : {}),
              ...(a.health?.lastErrorAt !== undefined ? { lastErrorAt: a.health.lastErrorAt } : {}),
              ...(a.health?.lastError !== undefined ? { lastError: a.health.lastError } : {}),
              ...(a.displayConfig ? a.displayConfig : {}),
            });
          }
        }
      } catch {
        // Keep cached/default statuses when gateway status RPC times out.
      }
    }

    return map;
  }

  #defaultPlatformStatus(platform: string): GatewayPlatformStatus {
    return {
      platform,
      enabled: false,
      connected: false,
      totalMessages: 0,
      running: false,
      streaming: null,
      toolProgress: 'off',
      showReasoning: false,
    };
  }

  #toPlatformItem(status: GatewayPlatformStatus): GatewayPlatformItem {
    return {
      platform: status.platform,
      enabled: status.enabled,
      connected: status.connected,
      totalMessages: status.totalMessages,
      ...(status.lastConnectedAt !== undefined ? { lastConnectedAt: status.lastConnectedAt } : {}),
      ...(status.lastErrorAt !== undefined ? { lastErrorAt: status.lastErrorAt } : {}),
      ...(status.lastError !== undefined ? { lastError: status.lastError } : {}),
    };
  }

  #requestStatus(timeoutMs: number = STATUS_REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const id = `status-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return this.#sendRpc(id, { type: 'gateway:getStatus', id }, timeoutMs, 'Gateway status request timeout') as Promise<Record<string, unknown>>;
  }

  #sendRpc(id: string, message: Record<string, unknown>, timeoutMs: number, timeoutMessage: string): Promise<unknown> {
    if (!this.#supervisor.isRunning()) {
      return Promise.reject(new Error('Gateway not running'));
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pendingRpcs.delete(id);
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      this.#pendingRpcs.set(id, { resolve, reject, timeout });
      if (!this.#supervisor.send(message)) {
        clearTimeout(timeout);
        this.#pendingRpcs.delete(id);
        reject(new Error('Failed to write message to gateway subprocess'));
      }
    });
  }

  #resolvePendingRpc(id: unknown, value: unknown): void {
    if (typeof id !== 'string') return;
    const pending = this.#pendingRpcs.get(id);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.#pendingRpcs.delete(id);
    pending.resolve(value);
  }

  #rejectAllPendingRpcs(err: Error): void {
    for (const [id, pending] of this.#pendingRpcs) {
      clearTimeout(pending.timeout);
      this.#pendingRpcs.delete(id);
      pending.reject(err);
    }
  }
}
