/**
 * Transport-neutral Gateway and IM Channel control-plane contract served by
 * `@duya/host` and consumed by CLI, Desktop, and automation surfaces.
 */

export interface GatewayChannelRef {
  readonly platform: string;
  readonly id: string;
  readonly name: string;
  readonly bound: boolean;
}

export interface GatewayAdapterStatusSnapshot {
  readonly platform: string;
  readonly running: boolean;
  readonly health?: {
    readonly connected?: boolean;
    readonly status?: string;
    readonly messageCount?: number;
    readonly lastMessageAt?: number;
    readonly lastConnectedAt?: number;
    readonly lastErrorAt?: number;
    readonly lastError?: string;
  };
  readonly capabilities?: readonly string[];
  readonly displayConfig?: {
    readonly streaming: boolean | null;
    readonly toolProgress: 'all' | 'new' | 'off';
    readonly showReasoning: boolean;
  };
  readonly error?: string;
}

export interface GatewaySessionSnapshot {
  readonly sessionId: string;
  readonly state: 'starting' | 'running' | 'idle' | 'paused' | 'terminating' | 'error';
  readonly workerId?: string;
  readonly createdAt: number;
  readonly lastActivityAt: number;
  readonly error?: string;
  readonly bridgeChannel?: string;
  readonly titleGenerated?: boolean;
}

export interface GatewayStatusResult {
  readonly running: boolean;
  readonly pid?: number;
  readonly startedAt?: number;
  readonly uptimeSec?: number;
  readonly channelCount: number;
  readonly channels: readonly GatewayChannelRef[];
  readonly autoStart?: boolean;
  readonly adapters?: readonly GatewayAdapterStatusSnapshot[];
  readonly sessions?: readonly GatewaySessionSnapshot[];
}

export interface GatewayStartOptions {
  readonly wait?: boolean;
  readonly timeoutMs?: number;
}

export interface GatewayStartResult {
  readonly ok: true;
  readonly pid?: number;
  readonly readyMs?: number;
  readonly warning?: string;
}

export interface GatewayStopResult {
  readonly ok: true;
  readonly stoppedMs: number;
  readonly alreadyStopped?: boolean;
}

export interface GatewayRestartResult {
  readonly ok: true;
  readonly pid?: number;
  readonly readyMs?: number;
  readonly warning?: string;
}

export interface GatewayChannelListItem {
  readonly id: string;
  readonly platform: string;
  readonly name: string;
  readonly guild?: string;
  readonly type: string;
  readonly source: 'directory' | 'binding';
  readonly bound: boolean;
  readonly lastActivityAt?: number;
}

export interface GatewayChannelInfo extends GatewayChannelListItem {
  readonly duyaSessionId?: string;
  readonly sdkSessionId?: string;
  readonly workingDirectory?: string;
  readonly model?: string;
}

export interface GatewayPlatformItem {
  readonly platform: string;
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly totalMessages: number;
  readonly lastConnectedAt?: number;
  readonly lastErrorAt?: number;
  readonly lastError?: string;
}

export interface GatewayPlatformStatus extends GatewayPlatformItem {
  readonly running: boolean;
  readonly streaming: boolean | null;
  readonly toolProgress: 'all' | 'new' | 'off';
  readonly showReasoning: boolean;
}

export interface GatewayChannelSendInput {
  readonly channelId?: string;
  readonly platform?: string;
  readonly chatId?: string;
  readonly text?: string;
  readonly filePath?: string;
}

export interface GatewayChannelSendResult {
  readonly ok: boolean;
  readonly platform: string;
  readonly platformChatId: string;
  readonly platformMsgId?: string;
  readonly error?: string;
}

export interface GatewayFeishuQrBeginResult {
  readonly success: boolean;
  readonly device_code?: string;
  readonly qr_url?: string;
  readonly user_code?: string;
  readonly interval?: number;
  readonly expire_in?: number;
  readonly error?: string;
}

export interface GatewayFeishuQrPollInput {
  readonly device_code: string;
  readonly interval: number;
  readonly expire_in: number;
}

export interface GatewayFeishuQrPollResult {
  readonly success: boolean;
  readonly app_id?: string;
  readonly app_secret?: string;
  readonly domain?: 'feishu' | 'lark';
  readonly open_id?: string;
  readonly error?: string;
}

export interface GatewayConfigSummary {
  readonly autoStart: boolean;
  readonly workingDirectory: string;
  readonly platforms: readonly {
    readonly platform: string;
    readonly enabled: boolean;
    readonly hasCredentials: boolean;
  }[];
}

export interface HostGatewayControlApiV1 {
  getGatewayStatus(): Promise<GatewayStatusResult>;
  startGateway(options?: GatewayStartOptions): Promise<GatewayStartResult>;
  stopGateway(): Promise<GatewayStopResult>;
  restartGateway(options?: GatewayStartOptions): Promise<GatewayRestartResult>;
  listChannels(platform?: string): Promise<readonly GatewayChannelListItem[]>;
  getChannel(id: string): Promise<GatewayChannelInfo | null>;
  listPlatforms(): Promise<readonly GatewayPlatformItem[]>;
  getPlatformStatus(platform: string): Promise<GatewayPlatformStatus>;
  listPlatformStatuses(): Promise<readonly GatewayPlatformStatus[]>;
  sendChannelMessage(input: GatewayChannelSendInput): Promise<GatewayChannelSendResult>;
  beginFeishuQr(domain?: string): Promise<GatewayFeishuQrBeginResult>;
  pollFeishuQr(begin: GatewayFeishuQrPollInput, domain?: string): Promise<GatewayFeishuQrPollResult>;
}
