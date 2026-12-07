import type { PolicyOverrides } from "@duya-ai/protocol";

export function parseSandboxConfig(input: unknown, resolveRoot: (root: string) => string): Partial<PolicyOverrides> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Sandbox configuration must be a JSON object");
  }

  const overrides: Partial<PolicyOverrides> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    switch (key) {
      case "network":
        if (value !== "allow" && value !== "deny" && value !== "proxy") throw new Error("Expected network to be allow, deny, or proxy");
        overrides.network = value;
        break;
      case "env":
        if (value !== "inherit" && value !== "core" && value !== "clean") throw new Error("Expected env to be inherit, core, or clean");
        overrides.env = value;
        break;
      case "caches":
        if (value !== "shared" && value !== "isolated") throw new Error("Expected caches to be shared or isolated");
        overrides.caches = value;
        break;
      case "read_roots":
      case "write_roots":
      case "deny_read":
      case "network_hosts": {
        if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string" && item.trim() !== "")) {
          throw new Error(`Expected ${key} to contain non-empty strings`);
        }
        overrides[key] = key === "read_roots" || key === "write_roots"
          ? value.map(resolveRoot)
          : value;
        break;
      }
      default:
        throw new Error(`Unknown sandbox option ${key}`);
    }
  }
  return overrides;
}
