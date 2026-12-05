import type { EnvironmentBinding, SecurityProfile } from "@duya/protocol";

export const securityProfiles = ["workspace", "read_only", "strict", "host"] as const;
export const HOST_PROFILE_NOTICE = "Host profile runs commands with your OS user permissions. Tool approvals follow the session approval policy.";

export function parseSecurityProfile(value: string | undefined): SecurityProfile {
  if (value === "inspect") return "read_only";
  const profile = securityProfiles.find((candidate) => candidate === value);
  if (!profile) throw new Error(`Expected a security profile: ${securityProfiles.join(", ")}`);
  return profile;
}

export function applySessionProfile(
  binding: EnvironmentBinding,
  profile: SecurityProfile,
): EnvironmentBinding {
  const previous = binding.overrides;
  // Selecting a profile must not silently carry custom exceptions into it.
  const restricted = profile !== "host";
  return {
    ...binding,
    profile,
    overrides: {
      network: restricted && previous.network === "deny" ? "deny" : null,
      ...(restricted && previous.network_hosts ? { network_hosts: previous.network_hosts } : {}),
      read_roots: [],
      write_roots: [],
      deny_read: previous.deny_read,
      env: restricted && previous.env === "clean" ? "clean" : null,
      caches: restricted && previous.caches === "isolated" ? "isolated" : null,
      env_vars: {},
    },
  };
}
