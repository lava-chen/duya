import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { startModelProviderServer } from "@duya/ai/provider";
import { createHostModelRuntime } from "./providers.js";
import { loadRegisteredProfiles, type RegisteredModelProfile } from "./config.js";
import type { KernelClient } from "@duya-ai/client-sdk";
import { createHash } from "node:crypto";
function digest(value: unknown) {
  const stable = (item: unknown): unknown => Array.isArray(item) ? item.map(stable)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, field]) => [key, stable(field)])) : item;
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}
type ModelDestination = {
  profile: string; provider: string; model: string; endpoint: string;
  localService: string | null; account?: string; routeOptions?: string;
};

function endpoint(raw: string | undefined) {
  if (!raw || raw.trim() !== raw || /[?#\\\s]/.test(raw)) return;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || !["https:", "http:"].includes(url.protocol)) return;
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url;
}
function explicitProfile(dataDir: string, id: string) {
  const matches = loadRegisteredProfiles(dataDir).filter(profile => profile?.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

type BoundDestination = {
  destination: ModelDestination;
  profile: RegisteredModelProfile;
  current: () => boolean;
  available: boolean;
};

export async function resolveDreamModel(
  client: KernelClient, dataDir: string, id: string, mode: "automatic" | "manual" = "automatic",
): Promise<BoundDestination | undefined> {
  const profile = explicitProfile(dataDir, id);
  if (!profile) return;
  const runtime = createHostModelRuntime(dataDir);
  const provider = "accountId" in profile ? runtime.listProviders().find(p => p.id === profile.providerId) : undefined;
  const url = endpoint("accountId" in profile ? profile.baseUrlOverride ?? provider?.baseUrl : profile.baseUrl);
  if (!url || ("accountId" in profile && !provider)) return;
  const model = "accountId" in profile ? profile.modelId : profile.upstreamModel;
  if (typeof model !== "string" || !model.trim()) return;
  const stamp = digest(profile);
  const current = () => {
    try {
      const next = explicitProfile(dataDir, id);
      return next !== undefined && digest(next) === stamp;
    } catch { return false; }
  };
  const destination: ModelDestination = {
    profile: id, model, endpoint: url.href, localService: null,
    provider: "accountId" in profile ? profile.providerId : profile.providerId ?? profile.protocol,
    ...("accountId" in profile ? { account: profile.accountId, routeOptions: digest(profile.providerOptions ?? {}) } : {}),
  };
  if (mode === "manual") return { destination, profile, current, available: true };
  const services = await client.call<{ providers: Array<{
    name: string; mode: string; state: string; profiles: Record<string, string>;
  }> }>("models.services.status");
  const service = services.providers.find(row => Object.hasOwn(row.profiles, id));
  if (service && ["managed", "auto-start"].includes(service.mode) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    const resource = "/models/" + id;
    const [{ resources }, { matches }] = await Promise.all([
      client.resources.list("/models/"),
      client.call<{ matches: boolean }>("models.services.matches_serial_local_route", { profile: id, endpoint: url.href }),
    ]);
    return {
      destination: { ...destination, localService: service.name }, profile, current,
      available: matches && service.state !== "starting_service" &&
        resources.some(item => item.resource === resource && item.action === "complete"),
    };
  }
  // Unmanaged loopback HTTP is intentionally not treated as verified local inference.
  const available = url.protocol === "https:" && ("accountId" in profile
    ? (await runtime.listReadyAccounts()).some(a => a.accountId === profile.accountId && a.providerId === provider?.id)
    : Boolean(profile.apiKey));
  return { destination, profile, current, available };
}

/** Manual user approval includes the configured route when the host can resolve it. */
export async function manualReflectionRoute(client: KernelClient, dataDir: string, id: string) {
  const resolved = await resolveDreamModel(client, dataDir, id, "manual");
  if (resolved) return { stamp: digest(resolved.destination), current: resolved.current };
  // Host operators can also mount custom providers without a models.json entry.
  const { resources } = await client.resources.list("/models/");
  return {
    stamp: digest(resources.filter(resource => resource.resource === "/models/" + id && resource.action === "complete")),
    current: () => explicitProfile(dataDir, id) === undefined,
  };
}

export async function mountApprovedDreamModel(client: KernelClient, dataDir: string, prefix: string,
  route: BoundDestination, authorized: () => boolean) {
  const base = new URL(route.destination.endpoint);
  const dir = await mkdtemp(path.join(tmpdir(), "duya-dream-model-"));
  let server: Awaited<ReturnType<typeof startModelProviderServer>> | undefined;
  let registered = false;
  const close = async () => {
    try {
      if (registered) await client.resources.unregisterProvider(prefix).catch(() => {});
      await server?.close();
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
  try {
    server = await startModelProviderServer({
      socketPath: path.join(dir, "model.sock"), prefix, profiles: [route.profile],
      runtime: createHostModelRuntime(dataDir),
      fetchImpl: (input, init) => {
        const target = URL.parse(input instanceof Request ? input.url : String(input));
        const basePath = base.pathname.replace(/\/$/, "");
        if (!authorized() || !target || target.origin !== base.origin || target.username || target.password ||
            (target.pathname !== base.pathname && !target.pathname.startsWith(basePath + "/"))) {
          throw new Error("Automatic reflection destination is no longer authorized");
        }
        return fetch(input, { ...init, redirect: "error" });
      },
    });
    await client.resources.registerProvider({
      prefix, disconnect_with_owner: true, descriptors: server.descriptors(),
      endpoint: { type: "unix_socket", path: server.socketPath },
    });
    registered = true;
    return { resource: prefix + route.destination.profile, close };
  } catch (error) {
    await close();
    throw error;
  }
}
