import type { EnvironmentBinding, GrantSpec, SecurityProfile } from "@duya/protocol";

export const securityProfiles = ["workspace", "read_only", "strict", "host"] as const;
export const HOST_PROFILE_NOTICE = "Host profile runs commands with your OS user permissions. Tool approvals follow the session approval policy.";

export function parseSecurityProfile(value: string | undefined): SecurityProfile {
  if (value === "inspect") return "read_only";
  const profile = securityProfiles.find((candidate) => candidate === value);
  if (!profile) throw new Error(`Expected a security profile: ${securityProfiles.join(", ")}`);
  return profile;
}

export type NewSessionProfile = SecurityProfile | "dev" | "auto";
export const newSessionProfiles = ["dev", "auto", ...securityProfiles] as const;

const DEV_REGISTRIES = [
  "registry.npmjs.org", "pypi.org", "files.pythonhosted.org",
  "index.crates.io", "static.crates.io", "crates.io",
];

export function parseNewSessionProfile(value: string): NewSessionProfile {
  return value === "dev" || value === "auto" ? value : parseSecurityProfile(value);
}

export function applySessionProfile(
  binding: EnvironmentBinding,
  profile: NewSessionProfile,
): EnvironmentBinding {
  if (profile === "auto") throw new Error("Auto requires an isolated workspace before starting the session.");
  const previous = binding.overrides;
  if (profile === "dev") {
    if (binding.environment.kind !== "local") {
      throw new Error("Dev egress is only available in a local Linux environment.");
    }
    const hosts = previous.network_hosts
      ? DEV_REGISTRIES.filter(host => previous.network_hosts?.some(value => value.toLowerCase() === host))
      : [...DEV_REGISTRIES];
    if (hosts.length === 0) throw new Error("No development registries are allowed by the current destination list.");
    return {
      ...binding,
      profile: "workspace",
      overrides: {
        network: "proxy", network_hosts: hosts, read_roots: [], write_roots: [],
        deny_read: [...new Set([...previous.deny_read, "**/.env", "**/.env.*"])],
        env: "clean", caches: "isolated", env_vars: {},
      },
    };
  }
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

export type TuiAutoWorkspace = (current: EnvironmentBinding) => Promise<EnvironmentBinding>;

export function autoWorkspaceGrants(grants: readonly GrantSpec[]): GrantSpec[] {
  return grants.map(grant => {
    if (grant.policy === "deny") return grant;
    const resource = grant.resource_pattern;
    if (resource === "/process" || resource === "/fs" || resource === "/net") {
      return { ...grant, policy: "allow" };
    }
    if (resource === "/actors" || resource === "/actors/*" || resource.startsWith("/models/")) {
      return grant;
    }
    return { ...grant, policy: "ask" };
  });
}
