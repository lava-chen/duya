import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GatewayInitConfig, HostGatewayLogger } from './types.js';

const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 2_000;
const GATEWAY_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_READY_TIMEOUT_MS = 30_000;

function moduleDir(): string | undefined {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
}

/**
 * Locate the executable `@duya/gateway` entry file without coupling `@duya/host`
 * to a compile-time import of `@duya/gateway`.
 *
 * Priority order:
 * 1. Explicit `explicitPath` option passed to Host
 * 2. `DUYA_GATEWAY_ENTRY` environment variable
 * 3. Packaged Electron resource bundle (`<resourcesPath>/gateway-bundle/gateway-process-entry.js`)
 * 4. Packaged sibling CLI bundle layout (`../gateway-bundle/gateway-process-entry.js`)
 * 5. Monorepo checkout bundle (`packages/gateway/bundle/gateway-process-entry.js`)
 * 6. Monorepo checkout dist (`packages/gateway/dist/index.js`)
 */
export function resolveGatewayEntryPath(explicitPath?: string): string | undefined {
  if (explicitPath && explicitPath.trim().length > 0) {
    return path.resolve(explicitPath.trim());
  }
  const envEntry = process.env.DUYA_GATEWAY_ENTRY;
  if (envEntry && envEntry.trim().length > 0) {
    return path.resolve(envEntry.trim());
  }

  const candidates: string[] = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    candidates.push(path.join(resourcesPath, 'gateway-bundle', 'gateway-process-entry.js'));
  }

  const dir = moduleDir();
  if (dir) {
    // From packages/host/dist/gateway or packages/host/src/gateway
    candidates.push(path.resolve(dir, '..', '..', '..', 'gateway', 'bundle', 'gateway-process-entry.js'));
    candidates.push(path.resolve(dir, '..', '..', '..', 'gateway', 'dist', 'index.js'));
    candidates.push(path.resolve(dir, '..', 'gateway-bundle', 'gateway-process-entry.js'));
  }

  const entry = process.argv[1];
  if (entry && entry.length > 0) {
    const entryDir = path.dirname(path.resolve(entry));
    candidates.push(path.resolve(entryDir, '..', 'gateway-bundle', 'gateway-process-entry.js'));
    candidates.push(path.resolve(entryDir, '..', '..', 'gateway', 'bundle', 'gateway-process-entry.js'));
    candidates.push(path.resolve(entryDir, '..', '..', 'gateway', 'dist', 'index.js'));
  }

  candidates.push(path.resolve(process.cwd(), 'packages', 'gateway', 'bundle', 'gateway-process-entry.js'));
  candidates.push(path.resolve(process.cwd(), 'packages', 'gateway', 'dist', 'index.js'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export interface GatewaySupervisorOptions {
  readonly resolveEntryPath?: () => string | undefined;
  readonly logger?: HostGatewayLogger;
  readonly onMessage: (msg: Record<string, unknown>) => void;
  readonly onExit?: (code: number | null, signal: string | null) => void;
}

/**
 * Instance-scoped subprocess supervisor for `@duya/gateway`.
 *
 * Runs cleanly under plain Node (`duya serve` / headless Host) as well as
 * inside Electron Main (with `ELECTRON_RUN_AS_NODE=1`).
 */
export class GatewayProcessSupervisor {
  #proc: ChildProcess | null = null;
  #startedAt: number | undefined;
  #retryCount = 0;
  #stopRequested = false;
  #restartTimer: ReturnType<typeof setTimeout> | null = null;
  #reloadInFlight: Promise<void> | null = null;
  #reloadPending: { config: GatewayInitConfig; source: string } | null = null;

  constructor(private readonly options: GatewaySupervisorOptions) {}

  get process(): ChildProcess | null {
    return this.#proc;
  }

  get pid(): number | undefined {
    return this.#proc?.pid;
  }

  get startedAt(): number | undefined {
    return this.#startedAt;
  }

  isRunning(): boolean {
    return this.#proc !== null && !this.#proc.killed && this.#proc.exitCode === null;
  }

  isReloading(): boolean {
    return this.#reloadInFlight !== null || this.#reloadPending !== null;
  }

  send(message: Record<string, unknown>): boolean {
    const proc = this.#proc;
    if (!proc || proc.killed || typeof proc.send !== 'function') return false;
    try {
      proc.send(message);
      return true;
    } catch {
      return false;
    }
  }

  start(initConfig: GatewayInitConfig): ChildProcess {
    if (this.isRunning() && this.#proc) {
      this.options.logger?.info('Gateway already running, skipping duplicate spawn', { pid: this.#proc.pid });
      return this.#proc;
    }

    this.#stopRequested = false;
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }

    const entryPath = this.options.resolveEntryPath?.() ?? resolveGatewayEntryPath();
    if (!entryPath || !fs.existsSync(entryPath)) {
      throw new Error(
        `Gateway entry not found${entryPath ? `: ${entryPath}` : ''}. Build @duya/gateway or set DUYA_GATEWAY_ENTRY.`,
      );
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    // Clear ELECTRON_NO_ATTACH_CONSOLE and run Electron binary as plain Node when inside Electron.
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    if (process.versions?.electron) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }

    this.options.logger?.info('Starting gateway process', { entryPath, electron: Boolean(process.versions?.electron) });

    const child = spawn(process.execPath, [entryPath], {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env,
      windowsHide: true,
    });

    this.#proc = child;
    this.#startedAt = Date.now();

    child.on('message', (raw: unknown) => {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        this.options.onMessage(raw as Record<string, unknown>);
      }
    });

    child.stdout?.on('data', (data: Buffer) => {
      const lines = data.toString('utf8').trim().split('\n');
      for (const line of lines) {
        if (!line) continue;
        this.options.logger?.debug(`[gateway:stdout] ${line}`);
      }
    });

    child.stderr?.on('data', (data: Buffer) => {
      const lines = data.toString('utf8').trim().split('\n');
      for (const line of lines) {
        if (!line || line.includes('[Weixin] Session expired, need to re-authenticate')) continue;
        this.options.logger?.warn(`[gateway:stderr] ${line}`);
      }
    });

    child.on('error', (error) => {
      this.options.logger?.error('Gateway process error', error);
      if (this.#proc === child) {
        this.#proc = null;
        this.#startedAt = undefined;
      }
    });

    child.on('exit', (code, signal) => {
      const intentional = this.#stopRequested;
      this.options.logger?.info('Gateway process exited', { code, signal, intentional });
      if (this.#proc === child) {
        this.#proc = null;
        this.#startedAt = undefined;
      }
      this.options.onExit?.(code, signal);

      if (intentional) {
        this.#retryCount = 0;
        return;
      }

      if (code === 1) {
        this.options.logger?.warn('Gateway authentication failure, disabling auto-restart');
        this.#retryCount = 0;
        return;
      }

      if (code !== 0 && code !== null && this.#retryCount < MAX_RETRIES) {
        const delayMs = BASE_RETRY_DELAY_MS * Math.pow(2, this.#retryCount);
        this.#retryCount += 1;
        this.options.logger?.warn('Gateway exited abnormally, scheduling restart', {
          code,
          signal,
          delayMs,
          attempt: this.#retryCount,
          maxRetries: MAX_RETRIES,
        });
        this.#restartTimer = setTimeout(() => {
          this.#restartTimer = null;
          if (!this.#stopRequested && !this.isRunning()) {
            try {
              const restarted = this.start(initConfig);
              this.waitForReady(restarted, DEFAULT_READY_TIMEOUT_MS)
                .then(() => {
                  if (this.#proc === restarted) {
                    restarted.send({ type: 'init', config: initConfig });
                  }
                })
                .catch((err) => {
                  this.options.logger?.error('Gateway crash recovery handshake failed', err instanceof Error ? err : new Error(String(err)));
                });
            } catch (err) {
              this.options.logger?.error('Gateway crash recovery spawn failed', err instanceof Error ? err : new Error(String(err)));
            }
          }
        }, delayMs);
        this.#restartTimer.unref?.();
      }
    });

    if (child.stdin) {
      try {
        child.stdin.write(`${JSON.stringify({ type: 'init', ...initConfig })}\n`);
      } catch {
        // Primary init arrives over IPC after gateway:ready.
      }
    }

    return child;
  }

  waitForReady(child: ChildProcess, timeoutMs: number = DEFAULT_READY_TIMEOUT_MS): Promise<void> {
    if (child.exitCode !== null) {
      return Promise.reject(new Error(`Gateway exited during startup with code ${child.exitCode}`));
    }
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        child.removeListener('message', onReady);
        child.removeListener('exit', onExit);
        child.removeListener('error', onError);
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Gateway startup timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      const onReady = (msg: Record<string, unknown>): void => {
        if (msg && (msg.type === 'gateway:ready' || msg.type === 'gateway:init:complete')) {
          cleanup();
          resolve();
        }
      };

      const onExit = (code: number | null): void => {
        cleanup();
        reject(new Error(`Gateway exited during startup with code ${code}`));
      };

      const onError = (err: Error): void => {
        cleanup();
        reject(err);
      };

      child.on('message', onReady);
      child.on('exit', onExit);
      child.on('error', onError);
    });
  }

  stop(): Promise<void> {
    this.#stopRequested = true;
    this.#retryCount = 0;
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }

    const proc = this.#proc;
    if (!proc) return Promise.resolve();

    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(forceKillTimer);
        if (this.#proc === proc) {
          this.#proc = null;
          this.#startedAt = undefined;
        }
        resolve();
      };

      const forceKillTimer = setTimeout(() => {
        if (!proc.killed) {
          this.options.logger?.warn('Gateway did not exit in time, forcing SIGKILL', { pid: proc.pid });
          try {
            proc.kill('SIGKILL');
          } catch {
            // Process may have exited concurrently.
          }
        }
        done();
      }, GATEWAY_STOP_TIMEOUT_MS);

      proc.once('exit', done);

      try {
        proc.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }

  async reload(config: GatewayInitConfig, source: string): Promise<void> {
    if (this.#reloadInFlight) {
      this.#reloadPending = { config, source };
      return this.#reloadInFlight;
    }

    this.#reloadInFlight = (async () => {
      try {
        this.options.logger?.info('Reloading gateway process', { source });
        await this.stop();
        const child = this.start(config);
        await this.waitForReady(child, DEFAULT_READY_TIMEOUT_MS).catch((err) => {
          this.options.logger?.error(
            'Gateway waitForReady after reload failed',
            err instanceof Error ? err : new Error(String(err)),
            { source },
          );
        });
        if (this.#proc === child && !child.killed) {
          this.send({ type: 'init', config });
        }
      } finally {
        this.#reloadInFlight = null;
      }
    })();

    try {
      await this.#reloadInFlight;
    } finally {
      const pending = this.#reloadPending;
      this.#reloadPending = null;
      if (pending) {
        void this.reload(pending.config, pending.source).catch(() => {
          // Error already logged in reload()
        });
      }
    }
  }
}
