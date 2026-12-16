export type CapabilityId = `${string}@${number}`;
const serviceType: unique symbol = Symbol("capability service");

/** A local token is a typed identity, never a grant or serialized credential. */
export interface CapabilityToken<Service> {
  readonly id: CapabilityId;
  readonly [serviceType]: (service: Service) => Service;
}

export function defineCapability<Service>(id: CapabilityId): CapabilityToken<Service> {
  if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+@[1-9][0-9]*$/.test(id)) {
    throw new Error("Invalid capability ID: expected namespace.name@major");
  }
  return Object.freeze({ id, [serviceType]: (service: Service) => service });
}
