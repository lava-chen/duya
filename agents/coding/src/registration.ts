import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { AgentManifestSchema, type AgentManifest } from "@duya/plugin";
import manifest from "../duya-plugin.json" with { type: "json" };

// Parsing through the schema keeps literal union types (trustTier, client) that a
// JSON import widens to `string`, and fails fast on a malformed manifest.
export const codingAgentManifest: AgentManifest = AgentManifestSchema.parse(manifest.agent);
export const DEFAULT_CODING_HARNESS_NAME = codingAgentManifest.harnessName ?? manifest.agent.name;

const [entry, ...entryArgs] = manifest.agent.entrypoint.args;

export interface CodingHarnessRegistration {
  readonly name: string;
  readonly spec: {
    readonly type: "command";
    readonly program: string;
    readonly args: string[];
    readonly cwd: null;
    readonly env: Record<string, string>;
  };
}

export interface ResolveCodingAgentHarnessOptions {
  name?: string;
  modelProfile?: string;
  idleMs?: number;
  enableMcpInstall?: boolean;
  program?: string;
  /** Optional process environment variables attached to the harness command spec. */
  env?: Readonly<Record<string, string>>;
}

/**
 * Resolves the built `duya-agent-coding` executable entrypoint relative to this package.
 * Both the source and built registration modules sit one level below the manifest.
 */
export function resolveCodingAgentBin(): string {
  const packageRoot = new URL("../", import.meta.url);
  const built = fileURLToPath(new URL(entry, packageRoot));
  if (fs.existsSync(built)) return built;
  throw new Error(
    `Could not locate the built Coding Agent harness at ${built}`,
  );
}

/**
 * Builds the Kernel harness registration spec for `@duya/agent-coding`.
 */
export function resolveCodingAgentHarness(
  options: ResolveCodingAgentHarnessOptions = {},
): CodingHarnessRegistration {
  const args = [resolveCodingAgentBin(), ...entryArgs];
  if (options.modelProfile) {
    args.push("--model", options.modelProfile);
  }
  if (options.enableMcpInstall) args.push("--enable-mcp-install");
  if (options.idleMs !== undefined) {
    args.push("--idle-ms", String(options.idleMs));
  }
  return {
    name: options.name ?? DEFAULT_CODING_HARNESS_NAME,
    spec: {
      type: "command",
      program: options.program ?? (manifest.agent.entrypoint.program === "node"
        ? process.execPath
        : manifest.agent.entrypoint.program),
      args,
      cwd: null,
      env: { DUYA_HARNESS_WARM_POOL: "1", ...(options.env ?? {}) },
    },
  };
}
