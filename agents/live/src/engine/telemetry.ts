import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface LiveTelemetryEvent {
  readonly event: string;
  readonly session_id?: string;
  readonly goal_version?: number;
  readonly t_capture_us?: number;
  readonly t_diff_ms?: number;
  readonly t_realtime_ttft_ms?: number;
  readonly t_kernel_ipc_ms?: number;
  readonly t_eis_emit_ms?: number;
  readonly t_preempt_dispatch_to_abort_signal_ms?: number;
  readonly detail?: string;
}

export function defaultTelemetryPath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "duya-live", "telemetry.jsonl");
}

export class LiveTelemetryLogger {
  private readonly filePath: string;
  private dirCreated = false;

  constructor(filePath = defaultTelemetryPath()) {
    this.filePath = filePath;
  }

  record(entry: LiveTelemetryEvent): void {
    try {
      if (!this.dirCreated) {
        mkdirSync(dirname(this.filePath), { recursive: true });
        this.dirCreated = true;
      }
      const row = JSON.stringify({
        ts_ms: Date.now(),
        ...entry,
      });
      appendFileSync(this.filePath, `${row}\n`, "utf8");
    } catch {
      // Telemetry failures never disrupt real-time session execution.
    }
  }
}
