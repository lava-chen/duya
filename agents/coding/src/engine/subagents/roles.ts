import type { CapabilityGrant, GrantConstraints, GrantSpec } from "@duya-ai/protocol";

export interface RoleRule {
  resource: string;
  actions: readonly string[];
  constraints?: Partial<GrantConstraints>;
}

export interface RolePolicy {
  readonly readOnlyWorkspace: boolean;
  readonly rules: readonly RoleRule[];
}

const safeGitEnv: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "core.fsmonitor",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.hooksPath",
  GIT_CONFIG_VALUE_1: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
};
const readOnlyProcess: RoleRule = {
  resource: "/process",
  actions: ["run"],
  constraints: {
    allowed_programs: ["/usr/bin/git"],
    allowed_arg_prefixes: [
      ["status"], ["rev-parse"], ["blame"],
      ["diff", "--no-ext-diff", "--no-textconv"],
      ["log", "--no-ext-diff", "--no-textconv"],
      ["show", "--no-ext-diff", "--no-textconv"],
    ],
    denied_args: ["-c", "--config-env", "--git-dir", "--work-tree", "--output", "--ext-diff", "--textconv", "--open-files-in-pager"],
    denied_arg_prefixes: ["-c", "--config-env", "--git-dir", "--work-tree", "--output", "--ext-diff", "--textconv", "--open-files-in-pager", "--exec", "--upload-pack", "--receive-pack"],
    allowed_env_vars: Object.keys(safeGitEnv),
    required_env_vars: safeGitEnv,
  },
};
const modelRule: RoleRule = { resource: "/models/*", actions: ["*"] };
const readRule: RoleRule = { resource: "/fs", actions: ["read", "readdir", "stat"] };

export const defaultRolePolicies: Readonly<Record<string, RolePolicy>> = {
  explorer: { readOnlyWorkspace: true, rules: [modelRule, readRule, readOnlyProcess] },
  reviewer: { readOnlyWorkspace: true, rules: [modelRule, readRule, readOnlyProcess] },
  worker: {
    readOnlyWorkspace: false,
    rules: [modelRule, { resource: "/fs", actions: ["*"] }, { resource: "/process", actions: ["run"] }],
  },
  coordinator: {
    readOnlyWorkspace: false,
    rules: [
      modelRule,
      { resource: "/fs", actions: ["*"] },
      { resource: "/process", actions: ["run"] },
      { resource: "/actors", actions: ["spawn", "list", "wait", "cancel", "send"] },
      { resource: "/actors/*", actions: ["send", "wait", "cancel", "read_entries"] },
    ],
  },
};

export class RolePolicies {
  private readonly policies = new Map(Object.entries(defaultRolePolicies));

  register(name: string, policy: RolePolicy): void {
    if (!name.trim()) throw new Error("Role name must be non-empty");
    this.policies.set(name, policy);
  }

  get(name: string): RolePolicy | undefined {
    return this.policies.get(name);
  }
}

function covers(parent: string, child: string): boolean {
  if (parent === "*" || parent === child) return true;
  if (!parent.endsWith("/*") || child === "*") return false;
  const prefix = parent.slice(0, -2);
  const base = child.endsWith("/*") ? child.slice(0, -2) : child;
  return base === prefix || base.startsWith(`${prefix}/`);
}

function intersect(parent: string[] | null | undefined, requested: string[] | null | undefined): string[] | null {
  if (parent == null) return requested == null ? null : [...requested];
  if (requested == null) return [...parent];
  return requested.filter((item) => parent.includes(item));
}

function intersectPaths(parent: string[] | null, requested: string[] | null | undefined): string[] | null {
  if (parent === null) return requested == null ? null : [...requested];
  if (requested == null) return [...parent];
  const normalize = (path: string): string | null => {
    if (!path.startsWith("/") || path.includes("\\") || path.includes("\0")) return null;
    const parts = path.split("/").filter((part) => part && part !== ".");
    return parts.includes("..") ? null : `/${parts.join("/")}`;
  };
  const contains = (prefix: string, path: string) =>
    prefix === "/" || path === prefix || path.startsWith(`${prefix}/`);
  return requested.flatMap((r) => parent.flatMap((p) => {
    const request = normalize(r);
    const existing = normalize(p);
    if (!request || !existing) return [];
    if (contains(existing, request)) return [request];
    if (contains(request, existing)) return [existing];
    return [];
  }));
}

function constrain(parent: GrantConstraints, requested: Partial<GrantConstraints>): GrantConstraints {
  if (requested.extra != null && JSON.stringify(requested.extra) !== JSON.stringify(parent.extra)) {
    throw new Error("Role extra constraints must match the parent grant");
  }
  for (const [key, value] of Object.entries(requested.required_env_vars ?? {})) {
    if (parent.required_env_vars?.[key] !== undefined && parent.required_env_vars[key] !== value) {
      throw new Error(`Role conflicts with parent environment constraint: ${key}`);
    }
  }
  const parentPrefixes = parent.allowed_arg_prefixes;
  const requestedPrefixes = requested.allowed_arg_prefixes;
  const prefixes = parentPrefixes && requestedPrefixes
    ? requestedPrefixes.flatMap((r) => parentPrefixes.flatMap((p) => {
      const common = Math.min(p.length, r.length);
      if (!p.slice(0, common).every((value, index) => value === r[index])) return [];
      return [p.length >= r.length ? p : r];
    }))
    : parentPrefixes ?? requestedPrefixes;
  return {
    ...parent,
    path_prefixes: intersectPaths(parent.path_prefixes, requested.path_prefixes),
    allowed_hosts: intersect(parent.allowed_hosts, requested.allowed_hosts),
    allowed_methods: intersect(parent.allowed_methods, requested.allowed_methods),
    allowed_programs: intersect(parent.allowed_programs, requested.allowed_programs),
    allowed_harnesses: intersect(parent.allowed_harnesses, requested.allowed_harnesses),
    allowed_secrets: intersect(parent.allowed_secrets, requested.allowed_secrets),
    max_timeout_ms: parent.max_timeout_ms === null ? requested.max_timeout_ms ?? null :
      Math.min(parent.max_timeout_ms, requested.max_timeout_ms ?? parent.max_timeout_ms),
    max_bytes: parent.max_bytes === null ? requested.max_bytes ?? null :
      Math.min(parent.max_bytes, requested.max_bytes ?? parent.max_bytes),
    allowed_env_vars: intersect(parent.allowed_env_vars, requested.allowed_env_vars) ?? undefined,
    required_env_vars: { ...parent.required_env_vars, ...requested.required_env_vars },
    ...(prefixes ? { allowed_arg_prefixes: prefixes } : {}),
    denied_args: [...new Set([...(parent.denied_args ?? []), ...(requested.denied_args ?? [])])],
    denied_arg_prefixes: [...new Set([...(parent.denied_arg_prefixes ?? []), ...(requested.denied_arg_prefixes ?? [])])],
  };
}

/** Build a role's candidate grants. Kernel validates the final attenuation again at spawn. */
export function buildRoleGrants(policy: RolePolicy, parent: readonly CapabilityGrant[], now = Date.now()): GrantSpec[] {
  const active = parent.filter((grant) => grant.revoked_at_ms === null &&
    (grant.expires_at_ms === null || grant.expires_at_ms > now));
  const grants: GrantSpec[] = [];
  for (const rule of policy.rules) {
    for (const source of active) {
      if (source.policy === "deny") continue;
      const resource = covers(source.resource_pattern, rule.resource) ? rule.resource
        : covers(rule.resource, source.resource_pattern) ? source.resource_pattern : null;
      if (!resource) continue;
      const actions = rule.actions.includes("*")
        ? [...source.actions]
        : rule.actions.filter((action) => source.actions.includes("*") || source.actions.includes(action));
      if (actions.length === 0) continue;
      grants.push({
        resource_pattern: resource,
        actions,
        policy: source.policy,
        constraints: constrain(source.constraints, rule.constraints ?? {}),
        expires_at_ms: source.expires_at_ms,
      });
    }
  }
  return grants;
}
