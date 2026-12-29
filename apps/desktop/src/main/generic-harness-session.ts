import type { LocalHarnessInspection } from "@duya/plugin/node";
import type { CreateSessionInput, SessionPort } from "@duya/plugin/session";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

type Result = Awaited<ReturnType<SessionPort["createSession"]>>;

/** Grant only the default model for an inspected local Harness, for this Actor. */
export async function createGenericHarnessSession(
  input: CreateSessionInput,
  options: {
    resolve(name: string): LocalHarnessInspection | undefined;
    confirm(harness: LocalHarnessInspection): Promise<boolean>;
    workspace(cwd: string): NonNullable<CreateSessionInput["environment"]>;
    spawn(input: CreateSessionInput): Promise<Result>;
  },
): Promise<Result | null> {
  if (input.harnessSpec?.type !== "template") return null;
  const name = input.harnessSpec.name;
  const inspected = options.resolve(name);
  if (!inspected) return null;
  if (input.protocol !== inspected.protocolId) throw new Error("Harness protocol does not match the installed artifact.");
  if (input.grants?.length) throw new Error("Local Harness session grants must be approved by the Host.");
  const models = inspected.requires?.models ?? [];
  if (!models.includes("default") && !models.includes("*")) return null;
  if (!await options.confirm(inspected)) throw new Error("Model access was not approved.");
  const current = options.resolve(name);
  if (!current || current.id !== inspected.id || current.integrity !== inspected.integrity ||
      current.protocolId !== inspected.protocolId || current.harnessName !== inspected.harnessName ||
      !(current.requires?.models ?? []).some(model => model === "default" || model === "*")) {
    throw new Error("Installed Harness changed while model access was being approved.");
  }
  let environment: CreateSessionInput["environment"];
  if (input.environment) {
    const cwd = input.environment.workspace?.cwd;
    if (input.environment.environment?.kind !== "local" || typeof cwd !== "string" || !isAbsolute(cwd)) {
      throw new Error("Expected a local workspace directory.");
    }
    const canonical = realpathSync(cwd);
    if (!statSync(canonical).isDirectory()) throw new Error("Expected a local workspace directory.");
    environment = options.workspace(canonical);
  }
  return options.spawn({ harnessSpec: { type: "template", name }, protocol: inspected.protocolId,
    ...(environment ? { environment } : {}), grants: [{
    resource_pattern: "/models/default", actions: ["complete"], policy: "allow",
    constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
      allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null },
    expires_at_ms: null,
  }] });
}
