import {
  decodeDexterReply, finite, frameId, pack, rect, sessionId, validJpeg, validRow,
  type DexterActions, type DexterRect, type DexterRow, type Outbound,
} from "./protocol.js";

type Phase = "new" | "config" | "view" | "warmup" | "idle" | "begin" | "active" | "end" | "closed";

interface Episode { id: string; instruction: string }

/** Transport-independent witness for Phase 2; registration and WebSocket ownership are deferred. */
export class DexterPredictionEpisode {
  private phase: Phase = "new";
  private episode?: Episode;
  private next?: Episode;
  private readonly used = new Set<string>();
  private lastFrame = -1;
  private latestRequest = -1;
  private lastResult = -1;

  constructor(private readonly send: (bytes: Uint8Array) => void) {}

  configure(platform: "linux" | "macos" | "windows"): void {
    this.require("new");
    this.phase = "config";
    this.write({ type: "config", protocol_version: 106, platform, package_version: "duya-0.1.0", features: [] });
  }

  setView(display: DexterRect, wanted: DexterRect, warmup: (capture: DexterRect) => Uint8Array): void {
    this.require("idle");
    if (!rect(display) || !rect(wanted)) throw new Error("Invalid Dexter view");
    this.warmup = warmup;
    this.phase = "view";
    this.write({ type: "view", display, wanted });
  }

  private warmup?: (capture: DexterRect) => Uint8Array;
  private readyView = false;

  begin(id: string, instruction: string): void {
    this.require("idle");
    if (!this.readyView) throw new Error("Dexter view must be warmed before opening an episode");
    this.open(this.reserve(id, instruction));
  }

  reset(id: string, instruction: string): void {
    this.require("active");
    this.next = this.reserve(id, instruction);
    this.phase = "end";
    this.write({ type: "session_end", session_id: this.episode!.id });
  }

  submit(input: { frame: Uint8Array | null; state: DexterRow; frameId: number; timeSeconds: number; request: boolean }): void {
    this.require("active");
    if (!frameId(input.frameId) || input.frameId <= this.lastFrame || !validRow(input.state) ||
        !finite(input.timeSeconds) || input.timeSeconds < 0 || typeof input.request !== "boolean" ||
        (!validJpeg(input.frame))) throw new Error("Invalid Dexter observation");
    this.lastFrame = input.frameId;
    if (input.request) this.latestRequest = input.frameId;
    this.write({
      type: "obs", session_id: this.episode!.id, frame: input.frame, state: input.state,
      frame_id: input.frameId, t: input.timeSeconds, request: input.request,
    });
  }

  receive(bytes: Uint8Array): DexterActions | undefined {
    if (this.phase === "closed") return;
    try {
      const message = decodeDexterReply(bytes);
      switch (message.type) {
        case "server_config": this.require("config"); this.phase = "idle"; break;
        case "view_set": {
          this.require("view");
          const frame = this.warmup?.(message.capture);
          this.warmup = undefined;
          if (!validJpeg(frame)) throw new Error("Dexter requires synthetic warmup JPEG matching the negotiated capture");
          this.phase = "warmup";
          this.write({ type: "warmup", frame });
          break;
        }
        case "view_refused": throw new Error("Dexter refused the requested view");
        case "warmup_done": this.require("warmup"); this.readyView = true; this.phase = "idle"; break;
        case "session_ready":
          if (message.session_id !== this.episode?.id) return;
          this.require("begin");
          this.phase = "active";
          this.write({ type: "instruction", session_id: message.session_id, text: this.episode.instruction, frame_id: 0 });
          break;
        case "session_ended":
          if (message.session_id !== this.episode?.id) return;
          this.require("end");
          if (this.next) {
            const next = this.next;
            this.next = undefined;
            this.open(next);
          } else this.close();
          break;
        case "actions":
          if (this.phase !== "active" || message.session_id !== this.episode?.id ||
              this.latestRequest < 0 || message.read_frame_id < this.latestRequest ||
              message.read_frame_id > this.lastFrame || message.read_frame_id <= this.lastResult) return;
          this.lastResult = message.read_frame_id;
          return message;
        case "obs_ack":
        case "keepalive": break;
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  /** Invalidates predictions immediately. The transport owner must also close the socket. */
  close(): void {
    this.phase = "closed";
    this.episode = this.next = undefined;
    this.warmup = undefined;
  }

  private reserve(id: string, instruction: string): Episode {
    if (!sessionId(id) || this.used.has(id) || this.used.size >= 1024 ||
        !instruction.trim() || Buffer.byteLength(instruction) > 4096) throw new Error("Invalid Dexter episode");
    this.used.add(id);
    return { id, instruction };
  }

  private open(episode: Episode): void {
    this.episode = episode;
    this.lastFrame = this.latestRequest = this.lastResult = -1;
    this.phase = "begin";
    this.write({ type: "session_begin", session_id: episode.id });
  }

  private write(message: Outbound): void {
    try { this.send(pack(message)); }
    catch (error) { this.close(); throw error; }
  }

  private require(expected: Phase): void {
    if (this.phase !== expected) throw new Error(`Dexter requires phase ${expected}`);
  }
}
