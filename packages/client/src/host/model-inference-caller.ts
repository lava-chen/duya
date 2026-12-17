import type { CapabilityToken, ProviderRoute } from "@duya/ai/inference";
import type { HostInferenceLease, InferenceLeaseRequest, TrustedInferenceHost } from "./model-inference-host.js";

declare const callerBrand: unique symbol;
/** Connection-local identity. JSON cannot serialize or reconstruct a valid caller handle. */
export interface InferenceCaller { readonly [callerBrand]: true }

interface Binding {
  readonly actor: InferenceLeaseRequest;
  readonly route: ProviderRoute;
  readonly abort: AbortController;
}

/**
 * Trusted composition only. bind() is not an RPC: a caller's Actor ID must be
 * established by the integrating Host from a trusted server-side source.
 * Do not pass renderer/workspace/harness input as bind() arguments.
 */
export function createInferenceCallerBoundary(host: TrustedInferenceHost) {
  const bindings = new WeakMap<InferenceCaller, Binding>();
  return {
    bind(requester: InferenceLeaseRequest, route: ProviderRoute): InferenceCaller {
      const caller = Object.freeze(Object.create(null)) as InferenceCaller;
      bindings.set(caller, {
        actor: Object.freeze({ ...requester }),
        route: Object.freeze({ ...route, model: Object.freeze({ ...route.model }) }),
        abort: new AbortController(),
      });
      return caller;
    },
    unbind(caller: InferenceCaller): void {
      bindings.get(caller)?.abort.abort(new Error("Model inference caller disconnected"));
      bindings.delete(caller);
    },
    async open<Service>(caller: InferenceCaller, token: CapabilityToken<Service>) {
      const binding = bindings.get(caller);
      if (!binding || binding.route.capabilityId !== token.id) throw new Error("Unrecognized model inference caller");
      return host.open(token, binding.route, binding.actor, binding.abort.signal);
    },
    async openSession<Service, Session>(caller: InferenceCaller, token: CapabilityToken<Service>,
      connect: (service: Service, lease: HostInferenceLease) => Session | Promise<Session>) {
      const binding = bindings.get(caller);
      if (!binding || binding.route.capabilityId !== token.id) throw new Error("Unrecognized model inference caller");
      return host.openSession(token, binding.route, binding.actor, connect, binding.abort.signal);
    },
  };
}

export type InferenceCallerBoundary = ReturnType<typeof createInferenceCallerBoundary>;
