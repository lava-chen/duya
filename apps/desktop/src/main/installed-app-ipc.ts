import { randomUUID } from "node:crypto";
import type { AppArtifactBinding, AppEventPage, TrustedAppPortAdapter } from "@duya-ai/client-sdk/app";
import type { JsonValue } from "@duya-ai/protocol";

export interface OwnedAppEndpoint {
  readonly binding: AppArtifactBinding;
  readBinding(): Promise<AppArtifactBinding | null>;
  readonly adapter: TrustedAppPortAdapter;
  /** Releases only this endpoint's ephemeral Host view; never a global cleanup. */
  close(): Promise<void>;
}
export type OpenOwnedApp = (pluginId: string) => Promise<OwnedAppEndpoint | null>;
type View = { owner: object; endpoint: OwnedAppEndpoint; sessions: Set<string>; inflight: boolean };
const MAX_HANDLES = 8, MAX_SESSIONS = 4, MAX_DATA_BYTES = 24 * 1024;
const label = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;

/** No generic WS client. The injected endpoint must atomically authenticate scoped send/poll at the owner. */
export function installedAppIpc(openOwnedApp?: OpenOwnedApp) {
  const views = new Map<string, View>();
  let openings = 0;
  let activeOwner: object | undefined;
  let generation = 0;
  const drop = (view: View) => { void view.endpoint.close().catch(() => {}); };
  function ownerChanged(owner: object | undefined) {
    if (activeOwner === owner) return;
    activeOwner = owner;
    generation++;
    for (const view of views.values()) drop(view);
    views.clear();
  }
  function viewOf(owner: object, handle: unknown) {
    if (typeof handle !== "string" || handle.length !== 36) throw new Error("Invalid App view handle");
    const view = views.get(handle);
    if (!view || activeOwner !== owner || view.owner !== owner) throw new Error("App view is not active");
    return view;
  }
  async function withOwned(owner: object, handle: unknown, run: (view: View) => Promise<unknown>) {
    const view = viewOf(owner, handle);
    if (view.inflight) throw new Error("App channel busy");
    view.inflight = true;
    try { return await run(view); } finally { view.inflight = false; }
  }
  const sessionOf = (view: View, session: unknown) => {
    if (typeof session !== "string" || !view.sessions.has(session)) throw new Error("App session is not owned by this view");
    return session;
  };
  return {
    ownerChanged,
    async open(owner: object, pluginId: unknown) {
      ownerChanged(owner);
      if (typeof pluginId !== "string" || !label.test(pluginId)) throw new Error("Invalid App ID");
      if (!openOwnedApp) return null;
      if (views.size + openings >= MAX_HANDLES) throw new Error("Too many App views");
      const openedAt = generation;
      openings++;
      try {
        const endpoint = await openOwnedApp(pluginId);
        if (!endpoint) return null;
        if (openedAt !== generation || owner !== activeOwner || endpoint.binding.pluginId !== pluginId) {
          await endpoint.close();
          return null;
        }
        const handle = randomUUID();
        const view = { owner, endpoint, sessions: new Set<string>(), inflight: false };
        views.set(handle, view);
        return { handle, binding: { ...endpoint.binding } };
      } finally { openings--; }
    },
    invoke(owner: object, action: unknown, handle: unknown, session?: unknown, arg?: unknown, data?: unknown) {
      if (action === "close") {
        const view = viewOf(owner, handle);
        views.delete(handle as string);
        return view.endpoint.close();
      }
      return withOwned(owner, handle, async view => {
        const { endpoint } = view;
        if (action === "readBinding") return endpoint.readBinding();
        if (action === "create") {
          if (view.sessions.size >= MAX_SESSIONS) throw new Error("Too many App sessions");
          const created = await endpoint.adapter.create();
          if (views.get(handle as string) !== view) {
            await endpoint.adapter.disposeUndelivered(created);
            throw new Error("App view closed during creation");
          }
          view.sessions.add(created);
          return created;
        }
        if (action === "disposeUndelivered") {
          const owned = sessionOf(view, session);
          await endpoint.adapter.disposeUndelivered(owned);
          view.sessions.delete(owned);
          return;
        }
        if (action === "send") {
          if (typeof arg !== "string" || !label.test(arg)) throw new Error("Invalid App command");
          const raw = JSON.stringify(data);
          if (!raw || Buffer.byteLength(raw) > MAX_DATA_BYTES) throw new Error("Invalid App payload");
          return endpoint.adapter.send(sessionOf(view, session), arg, JSON.parse(raw) as JsonValue);
        }
        if (action === "poll") {
          if (typeof arg !== "number" || !Number.isSafeInteger(arg) || arg < 0) throw new Error("Invalid App cursor");
          const page: AppEventPage = await endpoint.adapter.poll(sessionOf(view, session), arg);
          return page;
        }
        throw new Error("Invalid App operation");
      });
    },
  };
}
