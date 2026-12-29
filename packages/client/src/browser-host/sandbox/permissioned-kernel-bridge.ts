import { createLocalWorkspaceBinding, DuyaSessionClient } from "../../core/index.js";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { SessionCodec } from "@duya/plugin/session";
import type { GrantSpec } from "@duya-ai/protocol";

export const sandboxScopes = ["session:own", "agent:run", "workspace:read"] as const;
export type SandboxScope = (typeof sandboxScopes)[number];

const methods = {
  "session.create": "session:own",
  "session.list": "session:own",
  "session.get": "session:own",
  "session.entries": "session:own",
  "agent.run": "agent:run",
  "agent.cancel": "agent:run",
  "workspace.list": "workspace:read",
  "workspace.read": "workspace:read",
} as const satisfies Record<string, SandboxScope>;
type Method = keyof typeof methods;

interface OwnedSession {
  id: string;
  workspace: boolean;
  model: boolean;
}

interface Permissions {
  scopes: readonly SandboxScope[];
  workspace?: string;
}

interface BridgeOptions {
  kernel: KernelClient;
  endpoint: string;
  pluginId: string;
  sessionTemplate?: string;
  codec: SessionCodec;
  grants?: readonly GrantSpec[];
  permissions: Permissions;
  storage: Pick<Storage, "getItem" | "setItem">;
}

class BridgeError extends Error {}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BridgeError("Invalid parameters");
  return value as Record<string, unknown>;
}

function string(value: unknown, limit: number, empty = false): string {
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > limit) {
    throw new BridgeError("Invalid parameters");
  }
  return value;
}

export function bindPermissionedKernelBridge(port: MessagePort, options: BridgeOptions) {
  const { kernel, pluginId, endpoint, permissions, storage, sessionTemplate, codec, grants } = options;
  const scopes = new Set(permissions.scopes);
  // Owned sessions are random Kernel actor IDs. Kernel ports can change across a
  // Desktop restart, so the address is only an authority boundary, not an identity.
  const key = "duya.sandbox.sessions:" + JSON.stringify([pluginId]);
  const session = new DuyaSessionClient(kernel);
  let closed = false;
  const pending = new Set<number>();

  function ownedSessions(): OwnedSession[] {
    const data: unknown = JSON.parse(storage.getItem(key) ?? "[]");
    if (!Array.isArray(data)) throw new Error("Invalid session ownership data");
    return data.filter((item): item is OwnedSession =>
      item && typeof item.id === "string" && typeof item.workspace === "boolean" && typeof item.model === "boolean");
  }

  async function invoke(method: Method, params: Record<string, unknown>): Promise<unknown> {
    if (!scopes.has(methods[method]) || !scopes.has("session:own")) throw new BridgeError("Permission denied");
    if (method === "session.list") return { ids: ownedSessions().map(item => item.id) };
    if (method === "session.create") {
      if (!sessionTemplate) throw new BridgeError("No session template is available");
      // The mount and grants come exclusively from host approval and product configuration.
      const workspace = scopes.has("workspace:read") ? permissions.workspace : undefined;
      const model = scopes.has("agent:run");
      const environment = workspace ? createLocalWorkspaceBinding(workspace, "read_only") : undefined;
      if (environment && workspace) environment.workspace.roots = [{ path: workspace, mode: "read_only" }];
      const result = await session.createSession({
        harnessSpec: { type: "template", name: sessionTemplate },
        environment,
        grants: model ? [...(grants ?? [])] : [],
      });
      storage.setItem(key, JSON.stringify([
        ...ownedSessions(), { id: result.actor_id, workspace: Boolean(workspace), model },
      ]));
      return { id: result.actor_id, status: result.status };
    }

    const id = string(params.id, 128);
    const owned = ownedSessions().find(item => item.id === id);
    if (!owned) throw new BridgeError("Session is unavailable");
    switch (method) {
      case "session.get": {
        const { actor } = await kernel.actors.get(id);
        return { id, status: actor.status };
      }
      case "session.entries": {
        const after = params.after ?? 0;
        if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
          throw new BridgeError("Invalid parameters");
        }
        const { entries } = await kernel.actors.entries({ actor_id: id, after_seq: after, limit: 32 });
        return { entries: codec.projectEntries(entries), next: entries.at(-1)?.entry_seq ?? after };
      }
      case "agent.run": {
        if (!owned.model) throw new BridgeError("Create a session with agent:run enabled");
        const text = string(params.text, 32_768);
        const result = await kernel.channels.send({
          actor_id: id, payload: codec.encodeInput(text),
          priority: "normal",
          correlation_id: null,
          idempotency_key: crypto.randomUUID(),
        });
        return { seq: result.seq };
      }
      case "agent.cancel": {
        const { status } = await kernel.actors.signal(id, "CANCEL", "user_cancelled");
        return { status };
      }
      case "workspace.list":
      case "workspace.read": {
        if (!owned.workspace) throw new BridgeError("Session has no approved workspace");
        const path = string(params.path, 4096, method === "workspace.list");
        if (path && path.split("/").some(part => !part || part === "." || part === "..") || /[\\\x00]/.test(path)) {
          throw new BridgeError("Expected a relative workspace path");
        }
        if (method === "workspace.read") return { content: await session.readWorkspaceFile(id, path) };
        return session.listWorkspaceFiles(id, path, params.cursor == null ? undefined : string(params.cursor, 4096));
      }
    }
  }

  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (closed || !data || typeof data !== "object") return;
    const { id, method, params } = data as Record<string, unknown>;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0 || pending.has(id)) return;
    if (pending.size >= 4) {
      port.postMessage({ id, error: "Too many requests" });
      return;
    }
    if (typeof method !== "string" || !Object.hasOwn(methods, method)) {
      port.postMessage({ id, error: "Unknown method" });
      return;
    }
    pending.add(id);
    void (async () => {
      try {
        const value = await invoke(method as Method, record(params ?? {}));
        if (!closed) port.postMessage({ id, value });
      } catch (error) {
        if (!closed) port.postMessage({
          id, error: error instanceof BridgeError ? error.message : "Kernel request failed",
        });
      } finally {
        pending.delete(id);
      }
    })();
  };
  return () => {
    closed = true;
    port.onmessage = null;
    port.close();
  };
}
