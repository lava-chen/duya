import fs from "node:fs";
import { fileURLToPath } from "node:url";
import manifest from "../duya-plugin.json" with { type: "json" };

export const DEFAULT_COORDINATOR_HARNESS_NAME = "duya-coordinator" as const;
export const DEFAULT_COORDINATOR_WORKER_HARNESS_NAME = "duya-coordinator-worker" as const;
export const DEFAULT_CLI_WORKER_HARNESS_NAME = "duya-cli-worker" as const;

const [coordinatorEntry, ...coordinatorEntryArgs] = manifest.agent.entrypoint.args;
const workerEntries = new Map(
  manifest.contributes.workerHarnesses.map((item) => [item.name, item.entry]),
);
const coordinatorWorkerEntry = workerEntries.get(DEFAULT_COORDINATOR_WORKER_HARNESS_NAME) ?? "./dist/engine/worker-cli.cjs";
const cliWorkerEntry = workerEntries.get(DEFAULT_CLI_WORKER_HARNESS_NAME) ?? "./dist/engine/cli-worker-cli.cjs";

export interface CoordinatorHarnessRegistration {
  readonly name: string;
  readonly spec: {
    readonly type: "command";
    readonly program: string;
    readonly args: string[];
    readonly cwd: null;
    readonly env: Record<string, string>;
  };
}

function resolveBuiltBin(relativePath: string, label: string): string {
  const packageRoot = new URL("../", import.meta.url);
  const built = fileURLToPath(new URL(relativePath, packageRoot));
  if (fs.existsSync(built)) return built;
  throw new Error(`Could not locate built ${label} at ${built}. Run npm run -w @duya/agent-coordinator build first.`);
}

export function resolveCoordinatorHarness(
  options: { name?: string; program?: string; env?: Record<string, string> } = {},
): CoordinatorHarnessRegistration {
  const bin = resolveBuiltBin(coordinatorEntry, "Coordinator harness");
  return {
    name: options.name ?? DEFAULT_COORDINATOR_HARNESS_NAME,
    spec: {
      type: "command",
      program: options.program ?? (manifest.agent.entrypoint.program === "node"
        ? process.execPath
        : manifest.agent.entrypoint.program),
      args: [bin, ...coordinatorEntryArgs],
      cwd: null,
      env: { ...(options.env ?? {}) },
    },
  };
}

export function resolveCoordinatorWorkerHarness(
  options: { name?: string; program?: string; env?: Record<string, string> } = {},
): CoordinatorHarnessRegistration {
  const bin = resolveBuiltBin(coordinatorWorkerEntry, "Coordinator Worker harness");
  return {
    name: options.name ?? DEFAULT_COORDINATOR_WORKER_HARNESS_NAME,
    spec: {
      type: "command",
      program: options.program ?? process.execPath,
      args: [bin],
      cwd: null,
      env: { ...(options.env ?? {}) },
    },
  };
}

export function resolveCliWorkerHarness(
  options: { name?: string; program?: string; env?: Record<string, string> } = {},
): CoordinatorHarnessRegistration {
  const bin = resolveBuiltBin(cliWorkerEntry, "CLI Worker harness");
  return {
    name: options.name ?? DEFAULT_CLI_WORKER_HARNESS_NAME,
    spec: {
      type: "command",
      program: options.program ?? process.execPath,
      args: [bin],
      cwd: null,
      env: { ...(options.env ?? {}) },
    },
  };
}
