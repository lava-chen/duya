import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

export type AudioCaptureMode = "continuous" | "push_to_talk" | "muted";

/** 20 ms at 16 kHz mono s16le = 640 bytes; 40 ms = 1280 bytes. */
export const DEFAULT_AUDIO_CHUNK_BYTES = 1280;

export interface AudioCaptureOptions {
  readonly mode?: AudioCaptureMode;
  readonly chunkBytes?: number;
  readonly onChunk: (pcm16Base64: string) => void;
  readonly onError?: (err: Error) => void;
  /** Optional stream injection for deterministic unit tests without spawning pw-record. */
  readonly inputStream?: Readable;
}

export class AudioCaptureController {
  private mode: AudioCaptureMode;
  private pttActive = false;
  private readonly chunkBytes: number;
  private readonly onChunk: (pcm16Base64: string) => void;
  private readonly onError?: (err: Error) => void;
  private readonly injectedStream?: Readable;
  private child: ChildProcess | null = null;
  private buffer = Buffer.alloc(0);
  private started = false;

  constructor(options: AudioCaptureOptions) {
    this.mode = options.mode ?? "continuous";
    this.chunkBytes = options.chunkBytes ?? DEFAULT_AUDIO_CHUNK_BYTES;
    this.onChunk = options.onChunk;
    this.onError = options.onError;
    this.injectedStream = options.inputStream;
  }

  setMode(mode: AudioCaptureMode): void {
    this.mode = mode;
    if (mode !== "push_to_talk") {
      this.pttActive = false;
    }
  }

  setPushToTalkPressed(pressed: boolean): void {
    this.pttActive = pressed;
  }

  get currentMode(): AudioCaptureMode {
    return this.mode;
  }

  private shouldEmit(): boolean {
    if (this.mode === "continuous") return true;
    if (this.mode === "push_to_talk") return this.pttActive;
    return false;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    if (this.injectedStream) {
      this.attachStream(this.injectedStream);
      return;
    }

    if (this.mode === "muted") {
      return;
    }

    const child = spawn("pw-record", [
      "--format",
      "s16",
      "--rate",
      "16000",
      "--channels",
      "1",
      "-",
    ], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    child.on("error", (err) => {
      this.onError?.(err);
    });
    if (child.stdout) {
      this.attachStream(child.stdout);
    }
  }

  private attachStream(stream: Readable): void {
    stream.on("data", (chunk: Buffer) => {
      if (!this.shouldEmit()) {
        this.buffer = Buffer.alloc(0);
        return;
      }
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (this.buffer.length >= this.chunkBytes) {
        const slice = this.buffer.subarray(0, this.chunkBytes);
        this.buffer = this.buffer.subarray(this.chunkBytes);
        this.onChunk(slice.toString("base64"));
      }
    });
    stream.on("error", (err) => {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.buffer = Buffer.alloc(0);
    if (this.child) {
      const child = this.child;
      this.child = null;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
            resolve();
          }, 1000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
  }
}
