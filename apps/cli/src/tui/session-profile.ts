import type { SecurityProfile } from "@duya/protocol";

export const securityProfiles = ["workspace", "read_only", "strict", "host"] as const;
export const HOST_PROFILE_NOTICE = "Host profile runs commands with your OS user permissions. Tool approvals follow the session approval policy.";

export function parseSecurityProfile(value: string | undefined): SecurityProfile {
  const profile = securityProfiles.find((candidate) => candidate === value);
  if (!profile) throw new Error(`Expected a security profile: ${securityProfiles.join(", ")}`);
  return profile;
}
