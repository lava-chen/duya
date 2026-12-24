import type { JsonValue } from "@duya-ai/protocol";
export const APP_PROTOCOL: "duya.app/v1";
export interface AppEvent { name: string; data: JsonValue }
export interface AppEventPage { next: number; events: AppEvent[] }
export interface TrustedAppPortAdapter {
  create(): Promise<string>;
  disposeUndelivered(session: string): Promise<void>;
  send(session: string, command: string, data: JsonValue): Promise<void>;
  poll(session: string, after: number): Promise<AppEventPage>;
}
export function bindAppPort(port: MessagePort, adapter: TrustedAppPortAdapter): () => void;
export function createAppClient(port: MessagePort): {
  create(): Promise<string>;
  send(session: string, command: string, data: JsonValue): Promise<null>;
  poll(session: string, after?: number): Promise<AppEventPage>;
  close(): void;
};

export interface AppArtifactBinding {
  readonly pluginId: string;
  readonly version: string;
  readonly artifactIntegrity: `sha256-${string}`;
  readonly htmlSha256: string;
}
export function verifyAppViewBinding(
  binding: AppArtifactBinding, observed: AppArtifactBinding | null, pluginId: string, html: string,
): Promise<boolean>;
