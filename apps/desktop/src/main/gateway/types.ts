export type {
  GatewayInitConfig,
  GatewayProxyConfig,
  GatewaySessionState,
} from '@duya/host/gateway';

export interface PlatformConfig {
  type?: string;
  token?: string;
  appId?: string;
  appSecret?: string;
  accountId?: string;
  userId?: string;
  baseUrl?: string;
  cdnUrl?: string;
  weixinAccountId?: string;
  weixinUserId?: string;
  weixinToken?: string;
  weixinRefreshToken?: string;
  weixinBaseUrl?: string;
  weixinCdnBaseUrl?: string;
  platform?: string;
  tokenFromSettings?: string;
  appIdFromSettings?: string;
  appSecretFromSettings?: string;
}

export interface WorkerSpawnConfig {
  scriptPath: string;
  agentProcessEntry?: string;
  betterSqlite3Path?: string;
  envVars?: Record<string, string>;
}

export interface GatewayMessage {
  type: 'request' | 'response' | 'event' | 'error' | 'db:request' | 'db:response';
  id?: string;
  sessionId: string;
  action?: string;
  payload?: string;
  result?: string;
  event?: string;
  data?: string;
  error?: string;
}

export interface GatewayDbAction {
  type?: string;
  id?: string;
  sessionId?: string;
  action?: string;
  payload?: Record<string, unknown>;
}
