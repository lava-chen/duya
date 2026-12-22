// Browser-safe facade for a read-only catalog port supplied by a trusted Host.
export function createModelCatalogClient(port) {
  return Object.freeze({ models: Object.freeze({
    list: async (query = {}) => port.listCapabilities(parseModelCatalogQuery(query)),
  }) });
}

/** Validate at the Host boundary as well as in SDK consumers. */
export function parseModelCatalogQuery(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
      || Object.keys(input).some(key => !["interface", "providerId", "capabilities"].includes(key))) throw new TypeError("Invalid model catalog query");
  const { interface: kind, providerId, capabilities } = input;
  if (kind !== undefined && !["generation", "decision", "realtime", "action"].includes(kind)) throw new TypeError("Invalid model interface");
  if (providerId !== undefined && (typeof providerId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(providerId))) throw new TypeError("Invalid model provider");
  const query = { ...(kind === undefined ? {} : { interface: kind }), ...(providerId === undefined ? {} : { providerId }) };
  if (capabilities === undefined) return query;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(capabilities))) throw new TypeError("Invalid capability filter");
  const validators = kind === "decision" ? { batch: isBool, questionKind: v => ["choice", "predicate", "score"].includes(v) }
    : kind === "realtime" ? { tools: isBool, frameMode: v => ["sampled-video", "image-item", "none"].includes(v) }
      : kind === "action" ? { episodeReset: isBool } : undefined;
  if (!validators || Object.entries(capabilities).some(([key, value]) =>
    !Object.hasOwn(validators, key) || (value !== undefined && !validators[key](value)))) throw new TypeError("Invalid capability filter");
  return { ...query, capabilities: { ...capabilities } };
}
const isBool = value => typeof value === "boolean";
