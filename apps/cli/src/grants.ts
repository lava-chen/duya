import type { GrantSpec } from "@duya/protocol";

const EMPTY_CONSTRAINTS: GrantSpec["constraints"] = {
  path_prefixes: null,
  allowed_hosts: null,
  allowed_methods: null,
  allowed_programs: null,
  allowed_harnesses: null,
  max_timeout_ms: null,
  max_bytes: null,
  allowed_secrets: null,
  extra: null,
};

export function buildCodingGrants(
  opts: { autoApproveProcess?: boolean } = {},
): GrantSpec[] {
  return [
    {
      resource_pattern: "/models/*",
      actions: ["*"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    {
      resource_pattern: "/fs",
      actions: ["*"],
      policy: "allow",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
    {
      resource_pattern: "/process",
      actions: ["*"],
      policy: opts.autoApproveProcess ? "allow" : "ask",
      constraints: EMPTY_CONSTRAINTS,
      expires_at_ms: null,
    },
  ];
}
