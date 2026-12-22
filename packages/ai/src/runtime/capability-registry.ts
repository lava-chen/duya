import type { CapabilityId, CapabilityToken } from "../inference/capability.js";
import type { Authorization, CapabilityContext, ProviderRoute } from "../inference/governance.js";
import { awaitLease } from "./lease.js";

type Factory<Service> = (context: CapabilityContext) => Service | Promise<Service>;
type RouteEntry = { route: ProviderRoute; create: Factory<unknown> };
type TokenEntry = { token: object; routes: Map<string, RouteEntry> };

/** Explicit, process-local composition. No protocol dispatch or shared session manager. */
export class CapabilityRegistry {
  private readonly entries = new Map<CapabilityId, TokenEntry>();

  register<Service>(token: CapabilityToken<Service>, route: ProviderRoute, create: Factory<NoInfer<Service>>): void {
    if (route.capabilityId !== token.id) throw new Error("Capability route mismatch");
    const known = this.entries.get(token.id);
    if (known && known.token !== token) throw new Error("Duplicate capability token");
    const entry = known ?? { token, routes: new Map<string, RouteEntry>() };
    const key = routeKey(route);
    if (entry.routes.has(key)) throw new Error("Duplicate capability route");
    entry.routes.set(key, { route: Object.freeze({ ...route, model: Object.freeze({ ...route.model }) }), create });
    this.entries.set(token.id, entry);
  }

  /** Trusted Host read model: reveal registered identities, never credentials or endpoint bindings. */
  listModelIdentities<Service>(token: CapabilityToken<Service>): ProviderRoute["model"][] {
    const known = this.entries.get(token.id);
    if (known?.token !== token) return [];
    const models = new Map<string, ProviderRoute["model"]>();
    for (const { route } of known.routes.values()) {
      models.set(JSON.stringify([route.model.providerId, route.model.modelId]), route.model);
    }
    return [...models.values()];
  }

  async resolve<Service>(token: CapabilityToken<Service>, route: ProviderRoute, authorization: Authorization): Promise<Service> {
    const known = this.entries.get(token.id);
    const mounted = known?.token === token ? known.routes.get(routeKey(route)) : undefined;
    if (!mounted || mounted.route.capabilityId !== token.id) throw new Error("Capability route is not registered");
    const lease = await authorization.authorize(mounted.route);
    lease.signal.throwIfAborted();
    // Exact canonical token identity is checked at lookup; register enforces its service type.
    const service = await awaitLease(lease.signal, () => mounted.create({ route: mounted.route, lease }));
    return service as Service;
  }
}

function routeKey(route: ProviderRoute): string {
  return JSON.stringify([route.profileId, route.model.providerId, route.model.modelId, route.capabilityId,
    route.accountId, route.endpoint, route.revision]);
}
