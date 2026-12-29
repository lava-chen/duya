import net from "node:net";
import {
  DataChannelServerMessageSchema,
  type ActionNackEvent,
  type CaptureFrameBundleResponse,
  type FrameDeltaEvent,
  type PreemptionEvent,
  type RawVisualFrameEvent,
  type UiTreeDiff,
  type VisualEncoding,
} from "../protocol/index.js";

export interface DataChannelClientOptions {
  readonly socketPath: string;
  readonly sessionId: string;
  readonly streamToken: string;
  readonly maxFps?: number;
  readonly diffThreshold?: number;
  readonly maxEdgePx?: number;
  readonly encodings?: readonly VisualEncoding[];
  readonly displayId?: string;
  readonly stitchMonitors?: boolean;
  readonly includeUiTreeDiff?: boolean;
  readonly onRawFrame?: (frame: RawVisualFrameEvent) => void;
  readonly onFrameDelta?: (delta: FrameDeltaEvent) => void;
  readonly onUiTreeDelta?: (diff: UiTreeDiff) => void;
  readonly onActionNack?: (event: ActionNackEvent) => void;
  readonly onPreemption?: (event: PreemptionEvent) => void;
  readonly onError?: (err: Error) => void;
}

/**
 * Persistent read-only local UDS client to `duya-live-desktopd`'s authorized
 * perception data channel. Streams change-gated `FrameDelta` and `<15 ms`
 * `PreemptionEvent` pushes without touching Kernel SQLite.
 */
export class DataChannelClient {
  private readonly options: DataChannelClientOptions;
  private socket: net.Socket | null = null;
  private buffer = "";
  private reqSeq = 0;
  private readonly pendingBundles = new Map<
    string,
    { resolve: (b: CaptureFrameBundleResponse) => void; reject: (e: Error) => void }
  >();

  constructor(options: DataChannelClientOptions) {
    this.options = options;
  }

  connect(): Promise<void> {
    if (this.options.encodings?.includes("rgba8") && !this.options.onRawFrame) {
      return Promise.reject(new Error("RGBA8 requires an explicit local frame consumer"));
    }
    return new Promise((resolve, reject) => {
      let negotiated: VisualEncoding | undefined;
      let settled = false;
      const sock = net.createConnection(this.options.socketPath);
      this.socket = sock;
      sock.setEncoding("utf8");

      sock.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.options.onError?.(err);
        }
      });

      sock.once("connect", () => {
        sock.write(
          `${JSON.stringify({
            op: "handshake",
            session_id: this.options.sessionId,
            stream_token: this.options.streamToken,
            max_fps: this.options.maxFps ?? 1.0,
            diff_threshold: this.options.diffThreshold ?? 0.015,
            max_edge_px: this.options.maxEdgePx ?? 1024,
            encodings: this.options.encodings,
            display_id: this.options.displayId,
            ...(this.options.stitchMonitors !== undefined
              ? { stitch_monitors: this.options.stitchMonitors }
              : {}),
            ...(this.options.includeUiTreeDiff !== undefined
              ? { include_ui_tree_diff: this.options.includeUiTreeDiff }
              : {}),
          })}\n`,
        );
      });

      sock.on("data", (chunk: string) => {
        this.buffer += chunk;
        if (this.buffer.length > 4 * 1024 * 1024) { sock.destroy(new Error("perception message too large")); return; }
        let nl: number;
        while ((nl = this.buffer.indexOf("\n")) !== -1) {
          const line = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (!line) continue;

          let raw: unknown;
          try {
            raw = JSON.parse(line);
          } catch {
            continue;
          }
          const parsed = DataChannelServerMessageSchema.safeParse(raw);
          if (!parsed.success) continue;

          const msg = parsed.data;
          switch (msg.kind) {
            case "ready":
              if (msg.session_id !== this.options.sessionId || (this.options.encodings &&
                  (!msg.encoding || !this.options.encodings.includes(msg.encoding)))) {
                sock.destroy(new Error("perception codec negotiation failed"));
                return;
              }
              negotiated = msg.encoding ?? "jpeg";
              if (!settled) {
                settled = true;
                resolve();
              }
              break;
            case "frame_delta":
              if (negotiated !== "jpeg") { sock.destroy(new Error("unexpected JPEG frame")); return; }
              this.options.onFrameDelta?.(msg);
              break;
            case "raw_visual_frame":
              if (negotiated !== "rgba8") { sock.destroy(new Error("unexpected raw frame")); return; }
              this.options.onRawFrame?.(msg);
              break;
            case "ui_tree_delta":
              this.options.onUiTreeDelta?.(msg);
              break;
            case "action_nack":
              this.options.onActionNack?.(msg);
              break;
            case "preemption":
              this.options.onPreemption?.(msg);
              break;
            case "frame_bundle":
              if (msg.request_id && this.pendingBundles.has(msg.request_id)) {
                const pending = this.pendingBundles.get(msg.request_id)!;
                this.pendingBundles.delete(msg.request_id);
                pending.resolve(msg.bundle);
              }
              break;
            case "error": {
              const err = new Error(`${msg.code}: ${msg.message}`);
              if (!settled) {
                settled = true;
                reject(err);
                sock.destroy();
              } else {
                this.options.onError?.(err);
              }
              break;
            }
          }
        }
      });

      sock.on("close", () => {
        for (const [, pending] of this.pendingBundles) {
          pending.reject(new Error("data channel closed"));
        }
        this.pendingBundles.clear();
        if (!settled) {
          settled = true;
          reject(new Error("data channel closed before ready"));
        }
      });
    });
  }

  captureFrameBundle(
    historyOffsetMs = 100,
    maxEdgePx = 1024,
  ): Promise<CaptureFrameBundleResponse> {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error("data channel not connected"));
    }
    const requestId = `bundle_${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      this.pendingBundles.set(requestId, { resolve, reject });
      this.socket!.write(
        `${JSON.stringify({
          op: "capture_frame_bundle",
          request_id: requestId,
          history_offset_ms: historyOffsetMs,
          max_edge_px: maxEdgePx,
        })}\n`,
      );
    });
  }

  async close(): Promise<void> {
    if (this.socket) {
      this.socket.end();
      this.socket.destroy();
      this.socket = null;
    }
  }
}
