export type FunctionResponseScheduling = "SILENT" | "WHEN_IDLE" | "INTERRUPT";

export interface RealtimeToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface RealtimeToolResponse {
  readonly id: string;
  readonly name: string;
  readonly response: Record<string, unknown>;
  readonly scheduling?: FunctionResponseScheduling;
}

export interface RealtimeSessionEvents {
  onTextDelta?: (text: string) => void;
  onAudioDelta?: (pcmBase64: string, mimeType: string) => void;
  onToolCall?: (calls: readonly RealtimeToolCall[]) => void;
  onToolCallCancellation?: (ids: readonly string[]) => void;
  onInterrupted?: () => void;
  onTurnComplete?: () => void;
  onSessionResumed?: (handle: string) => void;
  onError?: (error: Error) => void;
}

export interface RealtimeSession {
  connect(): Promise<void>;
  sendAudioChunk(pcm16Base64: string): void;
  sendVideoFrame(jpegBase64: string): void;
  sendText(text: string): void;
  sendToolResponse(responses: readonly RealtimeToolResponse[]): void;
  close(): Promise<void>;
}
