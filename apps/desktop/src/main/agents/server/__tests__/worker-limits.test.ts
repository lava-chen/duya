import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import {
  getWorkerMaxMemoryMB,
  getWorkerIdleTtlMs,
  isLowPowerEnv,
  selectIdleSessionIds,
  workerLimitEnvFromConfig,
  WORKER_IDLE_TTL_MS,
  WORKER_IDLE_TTL_LOW_POWER_MS,
} from '../worker-limits';

// ESM module namespace is not configurable, so os must be mocked at the
// module level rather than via vi.spyOn.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    totalmem: vi.fn(actual.totalmem),
    cpus: vi.fn(actual.cpus),
  };
});

const GB = 1024 * 1024 * 1024;

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'DUYA_WORKER_MAX_MEMORY_MB',
  'DUYA_WORKER_IDLE_TTL_MS',
  'DUYA_LOW_POWER',
] as const;

function mockHardware(totalGB: number, cores: number): void {
  vi.mocked(os.totalmem).mockReturnValue(Math.round(totalGB * GB));
  vi.mocked(os.cpus).mockReturnValue(Array.from({ length: cores }, () => ({}) as os.CpuInfo));
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  vi.mocked(os.totalmem).mockRestore();
  vi.mocked(os.cpus).mockRestore();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const v = savedEnv[key];
    if (v === undefined) delete process.env[key];
    else process.env[key] = v;
  }
  vi.mocked(os.totalmem).mockRestore();
  vi.mocked(os.cpus).mockRestore();
});

describe('isLowPowerEnv', () => {
  it('picks up DUYA_LOW_POWER=1', () => {
    process.env.DUYA_LOW_POWER = '1';
    expect(isLowPowerEnv()).toBe(true);
  });
});

describe('getWorkerMaxMemoryMB', () => {
  it('gives low-spec machines 1024MB per worker', () => {
    mockHardware(4, 4);
    expect(getWorkerMaxMemoryMB()).toBe(1024);
  });

  it('gives machines with ≥8GB the default 2048MB', () => {
    mockHardware(16, 8);
    expect(getWorkerMaxMemoryMB()).toBe(2048);
  });

  it('env override wins', () => {
    mockHardware(4, 4);
    process.env.DUYA_WORKER_MAX_MEMORY_MB = '4096';
    expect(getWorkerMaxMemoryMB()).toBe(4096);
  });
});

describe('getWorkerIdleTtlMs', () => {
  it('defaults to 10 minutes', () => {
    expect(getWorkerIdleTtlMs(false)).toBe(WORKER_IDLE_TTL_MS);
    expect(WORKER_IDLE_TTL_MS).toBe(10 * 60 * 1000);
  });

  it('lowPower shortens the TTL to 4 minutes', () => {
    expect(getWorkerIdleTtlMs(true)).toBe(WORKER_IDLE_TTL_LOW_POWER_MS);
  });

  it('env override wins', () => {
    process.env.DUYA_WORKER_IDLE_TTL_MS = '60000';
    expect(getWorkerIdleTtlMs()).toBe(60000);
  });
});

describe('workerLimitEnvFromConfig', () => {
  it('returns empty env when no overrides are configured', () => {
    expect(workerLimitEnvFromConfig(undefined)).toEqual({});
    expect(workerLimitEnvFromConfig({})).toEqual({});
    expect(workerLimitEnvFromConfig({ lowPower: 'auto' })).toEqual({});
  });

  it('maps each worker-pool field to its DUYA_* env var', () => {
    expect(
      workerLimitEnvFromConfig({
        worker_idle_ttl_ms: 300000,
        worker_max_memory_mb: 4096,
      }),
    ).toEqual({
      DUYA_WORKER_IDLE_TTL_MS: '300000',
      DUYA_WORKER_MAX_MEMORY_MB: '4096',
    });
  });

  it('treats 0 / negative / non-number values as unset', () => {
    expect(workerLimitEnvFromConfig({ worker_idle_ttl_ms: -5 })).toEqual({});
    expect(workerLimitEnvFromConfig({ worker_max_memory_mb: NaN })).toEqual({});
  });
});

describe('selectIdleSessionIds', () => {
  const now = 1_000_000;
  const ttl = WORKER_IDLE_TTL_MS;

  it('reaps settled workers idle past the TTL', () => {
    const victims = selectIdleSessionIds(
      [
        { sessionId: 'a', lastActivityAt: now - ttl - 1, keepAlive: false, state: 'COMPLETED' },
        { sessionId: 'b', lastActivityAt: now - ttl + 1000, keepAlive: false, state: 'COMPLETED' },
      ],
      now,
      ttl,
    );
    expect(victims).toEqual(['a']);
  });

  it('does not reap workers with recent activity', () => {
    const victims = selectIdleSessionIds(
      [{ sessionId: 'a', lastActivityAt: now - 1000, keepAlive: false, state: 'IDLE' }],
      now,
      ttl,
    );
    expect(victims).toEqual([]);
  });

  it('never reaps streaming/completing workers regardless of idle time', () => {
    const victims = selectIdleSessionIds(
      [
        { sessionId: 'a', lastActivityAt: now - ttl * 10, keepAlive: false, state: 'STREAMING' },
        { sessionId: 'b', lastActivityAt: now - ttl * 10, keepAlive: false, state: 'COMPLETING' },
      ],
      now,
      ttl,
    );
    expect(victims).toEqual([]);
  });

  it('exempts keepAlive sessions', () => {
    const victims = selectIdleSessionIds(
      [{ sessionId: 'cron-shared', lastActivityAt: now - ttl * 10, keepAlive: true, state: 'IDLE' }],
      now,
      ttl,
    );
    expect(victims).toEqual([]);
  });

  it('treats a missing lastActivityAt as just spawned (not reaped)', () => {
    const victims = selectIdleSessionIds(
      [{ sessionId: 'a', lastActivityAt: undefined, keepAlive: false, state: 'IDLE' }],
      now,
      ttl,
    );
    expect(victims).toEqual([]);
  });
});
