import type { AppArtifactBinding, AppEventPage } from "@duya-ai/client-sdk/app";
import type { JsonValue } from "@duya-ai/protocol";

/** Only the owning Desktop window can call this. The sandbox receives a MessagePort, not this object. */
export interface InstalledAppPort {
  open(id: string): Promise<{ handle: string; binding: AppArtifactBinding } | null>;
  readBinding(handle: string): Promise<AppArtifactBinding | null>;
  create(handle: string): Promise<string>;
  disposeUndelivered(handle: string, session: string): Promise<void>;
  send(handle: string, session: string, command: string, data: JsonValue): Promise<void>;
  poll(handle: string, session: string, after: number): Promise<AppEventPage>;
  close(handle: string): Promise<void>;
}
