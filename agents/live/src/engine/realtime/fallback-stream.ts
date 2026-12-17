import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type {
  RealtimeSession,
  RealtimeSessionEvents,
  RealtimeToolResponse,
} from "./types.js";

export interface FallbackStreamSessionOptions {
  readonly conn: Pick<HarnessConnection, "invoke">;
  readonly modelResource?: string;
  readonly events?: RealtimeSessionEvents;
}

/**
 * Fallback `RealtimeSession` backed by Kernel `/models/default:complete`
 * streaming invocation when `GEMINI_API_KEY` is unavailable.
 */
export class FallbackStreamSession implements RealtimeSession {
  private readonly conn: Pick<HarnessConnection, "invoke">;
  private readonly modelResource: string;
  private readonly events: RealtimeSessionEvents;
  private latestFrameJpeg: string | null = null;
  private closed = false;

  constructor(options: FallbackStreamSessionOptions) {
    this.conn = options.conn;
    this.modelResource = options.modelResource ?? "/models/default";
    this.events = options.events ?? {};
  }

  async connect(): Promise<void> {
    this.closed = false;
  }

  sendAudioChunk(_pcm16Base64: string): void {
    // Text/PTT fallback ignores raw PCM chunks; text prompts drive turns.
  }

  sendVideoFrame(jpegBase64: string): void {
    this.latestFrameJpeg = jpegBase64;
  }

  sendText(text: string): void {
    if (this.closed) return;
    void this.runTurn(text);
  }

  sendToolResponse(_responses: readonly RealtimeToolResponse[]): void {}

  private async runTurn(prompt: string): Promise<void> {
    try {
      const reply = await this.conn.invoke(
        this.modelResource,
        "complete",
        {
          system: "You are Duya Live fallback assistant. Answer concisely for on-screen Ink display.",
          messages: [
            {
              role: "user",
              content: this.latestFrameJpeg
                ? `${prompt}\n[latest_frame_jpeg_bytes=${this.latestFrameJpeg.length}]`
                : prompt,
            },
          ],
          maxTokens: 256,
        },
        {
          sideEffect: false,
          stream: true,
          onDelta: (delta) => {
            if (typeof delta === "string") {
              this.events.onTextDelta?.(delta);
            } else if (delta && typeof delta === "object" && "text" in delta) {
              const t = (delta as { text?: unknown }).text;
              if (typeof t === "string") this.events.onTextDelta?.(t);
            }
          },
        },
      );
      const out = reply.output as { text?: unknown } | undefined;
      if (out && typeof out.text === "string" && out.text.length > 0) {
        this.events.onTextDelta?.(out.text);
      }
      this.events.onTurnComplete?.();
    } catch (err) {
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
