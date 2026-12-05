const labels = {
  standby: "standby",
  starting_service: "starting service",
  loading_model: "loading model",
  waiting_first_request: "awaiting first reply",
  ready: "ready",
  disconnected: "disconnected",
} as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Only profiles explicitly bound in the Kernel get a badge. Never use a model name as a profile ID. */
export function readLocalModelBadges(result: unknown): ReadonlyMap<string, string> {
  const badges = new Map<string, string>();
  if (!record(result) || !Array.isArray(result.providers)) return badges;
  for (const provider of result.providers as unknown[]) {
    if (!record(provider) || !record(provider.profiles)) continue;
    for (const [id, state] of Object.entries(provider.profiles)) {
      if (typeof state === "string" && Object.hasOwn(labels, state)) {
        badges.set(id, `local: ${labels[state as keyof typeof labels]}`);
      }
    }
  }
  return badges;
}
