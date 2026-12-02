/** Compatibility export. Worker resource policy belongs to @duya/host. */
export {
  WORKER_IDLE_TTL_LOW_POWER_MS,
  WORKER_IDLE_TTL_MS,
  getWorkerIdleTtlMs,
  getWorkerMaxMemoryMB,
  isLowPowerEnv,
  selectIdleSessionIds,
  workerLimitEnvFromConfig,
} from '@duya/host/worker-limits';
export type { IdleCandidate, WorkerPoolConfig } from '@duya/host/worker-limits';
