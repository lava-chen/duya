import type {
  RealtimeSession,
  RealtimeSessionEvents,
  RealtimeToolCall,
  RealtimeToolResponse,
} from "./types.js";

export const DEFAULT_GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-preview";
export const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.BidiGenerateContent";

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  removeEventListener(type: string, listener: (ev: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface GeminiLiveOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly systemInstruction?: string;
  /** Default false: Text-to-Ink first eliminates speaker-to-mic acoustic echo. */
  readonly audioOutput?: boolean;
  readonly resumptionHandle?: string;
  readonly events?: RealtimeSessionEvents;
  readonly webSocketFactory?: WebSocketFactory;
}

export function buildGeminiLiveToolsDeclaration() {
  return [
    {
      functionDeclarations: [
        {
          name: "ink_annotate",
          description: "Draw a non-intrusive visual highlight box or floating Ink text bubble directly on screen.",
          behavior: "NON_BLOCKING",
          parameters: {
            type: "OBJECT",
            properties: {
              x: { type: "INTEGER" },
              y: { type: "INTEGER" },
              w: { type: "INTEGER" },
              h: { type: "INTEGER" },
              label: { type: "STRING" },
              text: { type: "STRING" },
              ttl_ms: { type: "INTEGER" },
            },
          },
        },
        {
          name: "desktop_click",
          description: "Click a safe UI coordinate on the desktop.",
          behavior: "NON_BLOCKING",
          parameters: {
            type: "OBJECT",
            required: ["x", "y", "target_description"],
            properties: {
              x: { type: "INTEGER" },
              y: { type: "INTEGER" },
              button: { type: "STRING", enum: ["left", "right"] },
              double_click: { type: "BOOLEAN" },
              target_description: { type: "STRING" },
            },
          },
        },
        {
          name: "desktop_type",
          description: "Type benign text into the currently focused non-sensitive input.",
          behavior: "NON_BLOCKING",
          parameters: {
            type: "OBJECT",
            required: ["text"],
            properties: {
              text: { type: "STRING" },
              submit: { type: "BOOLEAN" },
            },
          },
        },
        {
          name: "desktop_press_keys",
          description: "Press a keyboard shortcut or navigation key sequence.",
          behavior: "NON_BLOCKING",
          parameters: {
            type: "OBJECT",
            required: ["keys"],
            properties: {
              keys: { type: "ARRAY", items: { type: "STRING" } },
            },
          },
        },
        {
          name: "desktop_scroll",
          description: "Scroll at the given screen coordinate.",
          behavior: "NON_BLOCKING",
          parameters: {
            type: "OBJECT",
            required: ["x", "y", "delta_x", "delta_y"],
            properties: {
              x: { type: "INTEGER" },
              y: { type: "INTEGER" },
              delta_x: { type: "INTEGER" },
              delta_y: { type: "INTEGER" },
            },
          },
        },
        {
          name: "desktop_sensitive_action",
          description:
            "Request explicit user trap approval for sensitive actions (passwords, payments, deletion, terminal commands).",
          behavior: "NON_BLOCKING",
          parameters: {
            type: "OBJECT",
            required: ["action_summary"],
            properties: {
              action_summary: { type: "STRING" },
              x: { type: "INTEGER" },
              y: { type: "INTEGER" },
              text: { type: "STRING" },
            },
          },
        },
      ],
    },
  ];
}

export class GeminiLiveSession implements RealtimeSession {
  private readonly options: GeminiLiveOptions;
  private readonly events: RealtimeSessionEvents;
  private readonly wsFactory: WebSocketFactory;
  private ws: WebSocketLike | null = null;
  private resumptionHandle: string | undefined;
  private closed = false;
  private setupComplete = false;

  constructor(options: GeminiLiveOptions) {
    this.options = options;
    this.events = options.events ?? {};
    this.resumptionHandle = options.resumptionHandle;
    this.wsFactory =
      options.webSocketFactory ??
      ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
  }

  get currentResumptionHandle(): string | undefined {
    return this.resumptionHandle;
  }

  buildSetupFrame(): Record<string, unknown> {
    const model =
      this.options.model ??
      process.env.DUYA_LIVE_GEMINI_MODEL ??
      DEFAULT_GEMINI_LIVE_MODEL;
    return {
      setup: {
        model,
        generationConfig: {
          // Text-to-Ink first eliminates speaker-to-mic echo; audioOutput opts into AUDIO.
          responseModalities: this.options.audioOutput ? ["AUDIO"] : ["TEXT"],
          // Keep thinking disabled to preserve FunctionResponse.scheduling without WS 1007.
          thinkingConfig: { thinkingBudget: 0 },
        },
        systemInstruction: {
          parts: [
            {
              text:
                this.options.systemInstruction ??
                "You are Duya Live, a real-time desktop assistant. Prefer concise on-screen Ink annotations and non-blocking actions. Route passwords, payments, deletion, or terminal submits through desktop_sensitive_action.",
            },
          ],
        },
        contextWindowCompression: {
          slidingWindow: {},
        },
        sessionResumption: this.resumptionHandle
          ? { handle: this.resumptionHandle }
          : {},
        tools: buildGeminiLiveToolsDeclaration(),
      },
    };
  }

  async connect(): Promise<void> {
    this.closed = false;
    await this.openSocket();
  }

  private openSocket(): Promise<void> {
    const url = `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(this.options.apiKey)}`;
    const socket = this.wsFactory(url);
    this.ws = socket;
    this.setupComplete = false;

    return new Promise((resolve, reject) => {
      let settled = false;

      const onOpen = () => {
        socket.send(JSON.stringify(this.buildSetupFrame()));
      };

      const onMessage = (ev: unknown) => {
        const rawData = (ev as { data?: unknown })?.data;
        const text =
          typeof rawData === "string"
            ? rawData
            : rawData instanceof ArrayBuffer
              ? Buffer.from(rawData).toString("utf8")
              : Buffer.isBuffer(rawData)
                ? rawData.toString("utf8")
                : String(rawData ?? "");

        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }

        if ("setupComplete" in payload && !settled) {
          settled = true;
          this.setupComplete = true;
          resolve();
        }
        this.handleServerMessage(payload, socket);
      };

      const onError = (ev: unknown) => {
        const err =
          ev instanceof Error
            ? ev
            : new Error(`Gemini Live WebSocket error: ${String((ev as { message?: unknown })?.message ?? "unknown")}`);
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.events.onError?.(err);
        }
      };

      const onClose = () => {
        if (!settled) {
          settled = true;
          reject(new Error("Gemini Live WebSocket closed before setupComplete"));
        }
      };

      socket.addEventListener("open", onOpen);
      socket.addEventListener("message", onMessage);
      socket.addEventListener("error", onError);
      socket.addEventListener("close", onClose);
    });
  }

  private handleServerMessage(
    msg: Record<string, unknown>,
    sourceSocket: WebSocketLike,
  ): void {
    const serverContent = msg.serverContent as Record<string, unknown> | undefined;
    if (serverContent) {
      if (serverContent.interrupted === true) {
        this.events.onInterrupted?.();
      }
      const modelTurn = serverContent.modelTurn as
        | { parts?: Array<Record<string, unknown>> }
        | undefined;
      if (Array.isArray(modelTurn?.parts)) {
        for (const part of modelTurn.parts) {
          if (typeof part.text === "string" && part.text.length > 0) {
            this.events.onTextDelta?.(part.text);
          }
          const inlineData = part.inlineData as
            | { mimeType?: string; data?: string }
            | undefined;
          if (inlineData?.data) {
            this.events.onAudioDelta?.(
              inlineData.data,
              inlineData.mimeType ?? "audio/pcm;rate=24000",
            );
          }
        }
      }
      if (serverContent.turnComplete === true) {
        this.events.onTurnComplete?.();
      }
    }

    const toolCall = msg.toolCall as
      | { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> }
      | undefined;
    if (Array.isArray(toolCall?.functionCalls) && toolCall.functionCalls.length > 0) {
      const calls: RealtimeToolCall[] = toolCall.functionCalls
        .filter((c) => typeof c.id === "string" && typeof c.name === "string")
        .map((c) => ({
          id: c.id!,
          name: c.name!,
          args: c.args && typeof c.args === "object" ? c.args : {},
        }));
      if (calls.length > 0) {
        this.events.onToolCall?.(calls);
      }
    }

    const cancellation = msg.toolCallCancellation as { ids?: string[] } | undefined;
    if (Array.isArray(cancellation?.ids) && cancellation.ids.length > 0) {
      this.events.onToolCallCancellation?.(cancellation.ids);
    }

    const resumption = msg.sessionResumptionUpdate as
      | { newHandle?: string; resumable?: boolean }
      | undefined;
    if (typeof resumption?.newHandle === "string" && resumption.newHandle.length > 0) {
      this.resumptionHandle = resumption.newHandle;
      this.events.onSessionResumed?.(resumption.newHandle);
    }

    if ("goAway" in msg && !this.closed && this.ws === sourceSocket) {
      void this.reconnectOnGoAway(sourceSocket);
    }
  }

  private async reconnectOnGoAway(expiringSocket: WebSocketLike): Promise<void> {
    try {
      await this.openSocket();
      expiringSocket.close(1000, "resumed");
    } catch (err) {
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.closed || !this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify(payload));
  }

  sendAudioChunk(pcm16Base64: string): void {
    if (!this.setupComplete) return;
    this.sendJson({
      realtimeInput: {
        audio: {
          mimeType: "audio/pcm;rate=16000",
          data: pcm16Base64,
        },
      },
    });
  }

  sendVideoFrame(jpegBase64: string): void {
    if (!this.setupComplete) return;
    this.sendJson({
      realtimeInput: {
        video: {
          mimeType: "image/jpeg",
          data: jpegBase64,
        },
      },
    });
  }

  sendText(text: string): void {
    if (!this.setupComplete) return;
    this.sendJson({
      clientContent: {
        turns: [{ role: "user", parts: [{ text }] }],
        turnComplete: true,
      },
    });
  }

  sendToolResponse(responses: readonly RealtimeToolResponse[]): void {
    if (!this.setupComplete || responses.length === 0) return;
    this.sendJson({
      toolResponse: {
        functionResponses: responses.map((r) => ({
          id: r.id,
          name: r.name,
          response: r.response,
          ...(r.scheduling ? { scheduling: r.scheduling } : {}),
        })),
      },
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.setupComplete = false;
    if (this.ws) {
      this.ws.close(1000, "client_close");
      this.ws = null;
    }
  }
}
