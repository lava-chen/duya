export {
  getDesktopGatewayService,
  createDesktopGatewayControlDelegate,
  registerGatewayIpcHandlers,
  startGateway,
  handleGatewayMessage,
  createOrResetGatewaySession,
  resetGatewaySession,
  resolveOrCreateGatewaySession,
  getSessionStates,
  getSessionState,
  forwardToGateway,
  isGatewaySession,
  sendToGatewayProcess,
  getOrBuildInitConfig,
  requestChannelSend,
} from './message-bus';
export { startGatewayProcess, stopGatewayProcess, waitForGatewayReady, isGatewayRunning, getGatewayProcess, reloadGatewayProcess, isGatewayReloading } from './lifecycle';
export { dispatchGatewayDbAction } from './db-bridge';
export { resolveGatewayWorkspace } from './config';
export { updateChannelStatus, getChannelStatus, getAllChannelStatuses, updateChannelDirectory, getChannelDirectory, resolveChannelName, isUserAllowed, getChannelAllowlist } from './channel-directory';
export type { ChannelEntry, ChannelStatus } from './channel-directory';
export type { GatewayInitConfig, PlatformConfig, GatewaySessionState, GatewayMessage, GatewayDbAction, WorkerSpawnConfig } from './types';
