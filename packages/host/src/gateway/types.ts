/**
 * Types for the Host-owned Gateway supervisor and message router.
 */

export interface HostGatewayLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, error?: Error, fields?: Record<string, unknown>): void;
}

export interface GatewayProxyConfig {
  globalEnabled: boolean;
  channels: Record<string, boolean>;
}

export interface GatewayPlatformEntry {
  platform: string;
  enabled: boolean;
  credentials: Record<string, string>;
  options?: Record<string, unknown>;
}

export interface GatewayInitConfig {
  platforms: GatewayPlatformEntry[];
  autoStart: boolean;
  proxyUrl?: string;
  proxyConfig?: GatewayProxyConfig;
  profileRoutes?: unknown;
  workingDirectory?: string;
}

export interface GatewaySessionState {
  sessionId: string;
  state: 'starting' | 'running' | 'idle' | 'paused' | 'terminating' | 'error';
  workerId?: string;
  createdAt: number;
  lastActivityAt: number;
  error?: string;
  bridgeChannel?: string;
  titleGenerated?: boolean;
}

export interface GatewayChannelDirectoryRecord {
  id: string;
  platform: string;
  name: string;
  guild?: string;
  type: string;
}

export interface GatewayChannelStatus {
  platform: string;
  running: boolean;
  connected: boolean;
  totalMessages: number;
  lastConnectedAt?: number;
  lastErrorAt?: number;
  lastError?: string;
  streaming: boolean | null;
  toolProgress: 'all' | 'new' | 'off';
  showReasoning: boolean;
}
