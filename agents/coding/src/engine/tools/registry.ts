import type { CapabilityGrant, GrantPolicy, VisibleMount, VisibleWorkspace } from "@duya-ai/protocol";
import type { ToolCapability } from "./capability.js";
import type { JsonValue } from "@duya-ai/protocol";

function normalizePath(path: string): string | null {
  if (!path.startsWith("/") || path.includes("\\") || path.includes("\0")) return null;
  const parts = path.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..")) return null;
  return `/${parts.join("/")}`;
}

function containsPath(prefix: string, path: string): boolean {
  const normalized = normalizePath(prefix);
  return normalized !== null && (normalized === "/" || path === normalized || path.startsWith(`${normalized}/`));
}

function specificity(pattern: string, resource: string): number | null {
  if (pattern === "*") return 0;
  if (pattern === resource) return new TextEncoder().encode(pattern).length * 2 + 2;
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -2);
    if (resource === prefix || resource.startsWith(`${prefix}/`)) {
      return new TextEncoder().encode(prefix).length * 2 + 1;
    }
  }
  return null;
}

function requiredStringProperty(schema: JsonValue | undefined, names: readonly string[]): { name: string; values?: string[] } | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const required = schema.required;
  const properties = schema.properties;
  if (!Array.isArray(required) || !properties || typeof properties !== "object" || Array.isArray(properties)) return undefined;
  for (const name of names) {
    if (!required.includes(name)) continue;
    const property = properties[name];
    if (!property || typeof property !== "object" || Array.isArray(property) || property.type !== "string") continue;
    if (typeof property.const === "string") return { name, values: [property.const] };
    if (Array.isArray(property.enum) && property.enum.every((value) => typeof value === "string")) {
      return { name, values: property.enum as string[] };
    }
    return { name };
  }
  return undefined;
}

/** Evaluate a concrete filesystem invocation using the Kernel's grant precedence. */
export function filesystemDecision(
  grants: readonly CapabilityGrant[],
  action: string,
  path: string,
  now = Date.now(),
): GrantPolicy {
  const normalized = normalizePath(path);
  if (!normalized) return "deny";
  const ranks: Record<GrantPolicy, number> = { allow: 1, ask: 2, deny: 3 };
  let best: { specificity: number; policy: GrantPolicy } | undefined;
  for (const grant of grants) {
    if (grant.revoked_at_ms !== null || (grant.expires_at_ms !== null && grant.expires_at_ms <= now)) continue;
    if (!grant.actions.includes("*") && !grant.actions.includes(action)) continue;
    const rank = specificity(grant.resource_pattern, "/fs");
    if (rank === null) continue;
    const prefixes = grant.constraints.path_prefixes;
    if (grant.policy !== "deny" && prefixes && !prefixes.some((prefix) => containsPath(prefix, normalized))) continue;
    if (!best || rank > best.specificity || (rank === best.specificity && ranks[grant.policy] > ranks[best.policy])) {
      best = { specificity: rank, policy: grant.policy };
    }
  }
  return best?.policy ?? "deny";
}

/** Artifact writes must be explicitly allowed and covered by a writable workspace. */
export function canWriteArtifact(
  grants: readonly CapabilityGrant[],
  mounts: readonly VisibleMount[],
  workspace: VisibleWorkspace | null | undefined,
  path: string,
): boolean {
  const normalized = normalizePath(path);
  if (!normalized || filesystemDecision(grants, "write", normalized) !== "allow") return false;
  return mountAllows(mounts, workspace, normalized, true);
}

export function mountAllows(
  mounts: readonly VisibleMount[],
  workspace: VisibleWorkspace | null | undefined,
  path: string,
  write: boolean,
): boolean {
  const roots = workspace?.roots.map((root) => ({ path: root.path, mode: root.mode })) ??
    mounts.map((mount) => ({ path: mount.virtual_path, mode: mount.mode }));
  const mapped = workspace?.alias && containsPath(workspace.alias, path) && roots[0]
    ? `${roots[0].path.replace(/\/$/, "")}${path.slice(workspace.alias.length)}`
    : path;
  const matching = roots.filter((root) => containsPath(root.path, mapped))
    .sort((a, b) => b.path.length - a.path.length);
  return Boolean(matching[0] && (!write || matching[0].mode === "read_write"));
}

/** Determine whether all filesystem operations of a tool share a usable path. */
export function filesystemToolVisible(
  grants: readonly CapabilityGrant[],
  mounts: readonly VisibleMount[],
  workspace: VisibleWorkspace | null | undefined,
  actions: readonly string[],
): boolean {
  const candidates = new Set<string>();
  for (const mount of mounts) candidates.add(mount.virtual_path);
  for (const root of workspace?.roots ?? []) candidates.add(root.path);
  if (workspace?.alias) candidates.add(workspace.alias);
  for (const grant of grants) {
    for (const prefix of grant.constraints.path_prefixes ?? []) candidates.add(prefix);
  }
  return [...candidates].some((path) => {
    const normalized = normalizePath(path);
    return normalized !== null &&
      mountAllows(mounts, workspace, normalized, actions.includes("write")) &&
      actions.every((action) => filesystemDecision(grants, action, normalized) !== "deny");
  });
}

/** Check whether a particular structured process invocation can trigger an effect. */
export function processDecision(
  grants: readonly CapabilityGrant[],
  program: string,
  args: readonly string[],
  cwd: string,
  timeoutMs = 60_000,
  now = Date.now(),
  env: Readonly<Record<string, string>> = {},
): GrantPolicy {
  const normalized = normalizePath(cwd);
  if (!normalized) return "deny";
  const ranks: Record<GrantPolicy, number> = { allow: 1, ask: 2, deny: 3 };
  let best: { specificity: number; policy: GrantPolicy } | undefined;
  for (const grant of grants) {
    if (grant.revoked_at_ms !== null || (grant.expires_at_ms !== null && grant.expires_at_ms <= now)) continue;
    if (!grant.actions.includes("*") && !grant.actions.includes("run")) continue;
    const rank = specificity(grant.resource_pattern, "/process");
    if (rank === null) continue;
    const c = grant.constraints;
    if (grant.policy !== "deny") {
      if (c.path_prefixes && !c.path_prefixes.some((prefix) => containsPath(prefix, normalized))) continue;
      if (c.allowed_programs && !c.allowed_programs.includes(program)) continue;
      if (c.allowed_env_vars && Object.keys(env).some((key) => !c.allowed_env_vars!.includes(key))) continue;
      if (c.required_env_vars && Object.entries(c.required_env_vars).some(([key, value]) =>
        key.startsWith("DUYA_") || env[key] !== value)) continue;
      if (c.allowed_arg_prefixes && !c.allowed_arg_prefixes.some((prefix) =>
        prefix.every((value, index) => args[index] === value))) continue;
      if (args.some((arg) => c.denied_args?.includes(arg) ||
        c.denied_arg_prefixes?.some((prefix) => arg.startsWith(prefix)))) continue;
      if (c.max_timeout_ms !== null && timeoutMs > c.max_timeout_ms) continue;
    }
    if (!best || rank > best.specificity || (rank === best.specificity && ranks[grant.policy] > ranks[best.policy])) {
      best = { specificity: rank, policy: grant.policy };
    }
  }
  return best?.policy ?? "deny";
}

export function codingToolVisible(
  capability: ToolCapability | undefined,
  grants: readonly CapabilityGrant[],
  mounts: readonly VisibleMount[],
  workspace: VisibleWorkspace | null | undefined,
  defaultCwd: string,
): boolean {
  if (!capability) return true;
  if (capability.kind === "resources") {
    return capability.targets.some(({ resource, action, schema }) => {
      const ranks: Record<GrantPolicy, number> = { allow: 1, ask: 2, deny: 3 };
      let best: { specificity: number; policy: GrantPolicy } | undefined;
      const requiredPath = requiredStringProperty(schema, ["path", "cwd", "from"]);
      const requiredProgram = requiredStringProperty(schema, ["program"]);
      for (const grant of grants) {
        if (grant.revoked_at_ms !== null || (grant.expires_at_ms !== null && grant.expires_at_ms <= Date.now())) continue;
        if (!grant.actions.includes("*") && !grant.actions.includes(action)) continue;
        const rank = specificity(grant.resource_pattern, resource);
        if (rank === null) continue;
        if (grant.policy !== "deny") {
          const prefixes = grant.constraints.path_prefixes;
          if (requiredPath && prefixes && !prefixes.some((prefix) => {
            const normalized = normalizePath(prefix);
            return normalized !== null && (!requiredPath.values ||
              requiredPath.values.some((value) => {
                const path = normalizePath(value);
                return path !== null && containsPath(normalized, path);
              }));
          })) continue;
          const programs = grant.constraints.allowed_programs;
          if (requiredProgram && programs && !programs.some((program) =>
            !requiredProgram.values || requiredProgram.values.includes(program))) continue;
        }
        if (!best || rank > best.specificity || (rank === best.specificity && ranks[grant.policy] > ranks[best.policy])) {
          best = { specificity: rank, policy: grant.policy };
        }
      }
      return best !== undefined && best.policy !== "deny";
    });
  }
  if (capability.kind === "actor") {
    const action = capability.action;
    const targets = action === "spawn" || action === "list"
      ? ["/actors"]
      : ["/actors/__candidate__", ...grants.map((grant) => grant.resource_pattern)
        .filter((pattern) => pattern.startsWith("/actors/") && !pattern.includes("*"))];
    const permitted = (action: string, target: string): boolean => {
    const ranks: Record<GrantPolicy, number> = { allow: 1, ask: 2, deny: 3 };
    let best: { specificity: number; policy: GrantPolicy } | undefined;
    for (const grant of grants) {
      if (grant.revoked_at_ms !== null || (grant.expires_at_ms !== null && grant.expires_at_ms <= Date.now())) continue;
      if (!grant.actions.includes("*") && !grant.actions.includes(action)) continue;
      const rank = specificity(grant.resource_pattern, target);
      if (rank === null) continue;
      if (action === "spawn" && grant.policy !== "deny" && grant.constraints.allowed_harnesses?.length === 0) continue;
      if (!best || rank > best.specificity || (rank === best.specificity && ranks[grant.policy] > ranks[best.policy])) {
        best = { specificity: rank, policy: grant.policy };
      }
    }
    return best?.policy === "allow";
    };
    return targets.some((target) => permitted(action, target) &&
      (capability.requires ?? []).every((required) =>
        permitted(required, required === "list" ? "/actors" : target)));
  }
  if (capability.kind === "filesystem") {
    return filesystemToolVisible(grants, mounts, workspace, capability.actions);
  }
  if (capability.mode === "fixed") {
    const { cwd, program, args, env, timeoutMs } = capability;
    if (capability.requiresFilesystemRead && filesystemDecision(grants, "read", cwd) !== "allow") return false;
    return mountAllows(mounts, workspace, cwd, false) &&
      args.some(argv => processDecision(grants, program, argv, cwd, timeoutMs, Date.now(), env) !== "deny");
  }
  const shell = capability.mode === "shell";
  const paths = new Set([defaultCwd, ...mounts.map((mount) => mount.virtual_path)]);
  if (workspace) {
    paths.add(workspace.cwd);
    if (workspace.alias) paths.add(workspace.alias);
    for (const root of workspace.roots) paths.add(root.path);
  }
  for (const grant of grants) {
    for (const prefix of grant.constraints.path_prefixes ?? []) paths.add(prefix);
  }
  const invocations: Array<{ program: string; args: string[]; env: Record<string, string> }> = shell
    ? [{ program: "/bin/sh", args: ["-c", ""], env: {} }, { program: "/bin/sh", args: ["-c", "true"], env: {} }]
    : [{ program: "/bin/true", args: [], env: {} }];
  const timeouts = new Set([60_000]);
  for (const grant of grants) {
    const programs = shell ? ["/bin/sh"] : (grant.constraints.allowed_programs ?? ["/bin/true"]);
    for (const program of programs) {
      for (const prefix of grant.constraints.allowed_arg_prefixes ?? [[]]) {
        if (shell) {
          if (prefix.length === 2 && prefix[0] === "-c") invocations.push({ program, args: [...prefix], env: {} });
          if (prefix.length === 0 || (prefix.length === 1 && prefix[0] === "-c")) {
            const denied = grant.constraints.denied_args ?? [];
            const deniedPrefixes = grant.constraints.denied_arg_prefixes ?? [];
            if (!deniedPrefixes.includes("")) {
              const count = denied.length + deniedPrefixes.length + 1;
              for (let index = 0; index < count; index++) {
                const codepoint = 0x10000 + index;
                if (codepoint > 0x10ffff) break;
                const command = String.fromCodePoint(codepoint);
                if (!denied.includes(command) && !deniedPrefixes.some((item) => command.startsWith(item))) {
                  invocations.push({ program, args: ["-c", command], env: {} });
                  break;
                }
              }
            }
          }
        } else {
          const env = Object.fromEntries(Object.entries(grant.constraints.required_env_vars ?? {})
            .filter((entry): entry is [string, string] => typeof entry[1] === "string"));
          invocations.push({ program, args: [...prefix], env });
        }
      }
    }
    if (grant.constraints.max_timeout_ms !== null && (shell || grant.constraints.max_timeout_ms > 0)) {
      timeouts.add(grant.constraints.max_timeout_ms);
    }
  }
  return [...paths].some((cwd) =>
    mountAllows(mounts, workspace, cwd, false) &&
    invocations.some(({ program, args, env }) => [...timeouts].some((timeout) =>
      processDecision(grants, program, args, cwd, timeout, Date.now(), env) !== "deny")));
}
