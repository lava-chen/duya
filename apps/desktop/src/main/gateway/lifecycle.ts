import type { ChildProcess } from 'child_process';
import type { GatewayInitConfig } from './types';
import { getDesktopGatewaySupervisor } from './message-bus';

export function startGatewayProcess(initConfig: GatewayInitConfig): ChildProcess {
  return getDesktopGatewaySupervisor().start(initConfig);
}

export function stopGatewayProcess(): Promise<void> {
  return getDesktopGatewaySupervisor().stop();
}

export function reloadGatewayProcess(config: GatewayInitConfig, source: string): Promise<void> {
  return getDesktopGatewaySupervisor().reload(config, source);
}

export function isGatewayReloading(): boolean {
  return getDesktopGatewaySupervisor().isReloading();
}

export function isGatewayRunning(): boolean {
  return getDesktopGatewaySupervisor().isRunning();
}

export function getGatewayProcess(): ChildProcess | null {
  return getDesktopGatewaySupervisor().process;
}

export function waitForGatewayReady(
  _initConfig: GatewayInitConfig,
  child: ChildProcess,
  timeoutMs: number = 30_000,
): Promise<void> {
  return getDesktopGatewaySupervisor().waitForReady(child, timeoutMs);
}
