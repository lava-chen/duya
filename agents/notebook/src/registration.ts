import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_NOTEBOOK_HARNESS_NAME = "duya-notebook" as const;

export interface NotebookHarnessRegistration {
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
  throw new Error(
    `Could not locate built ${label} at ${built}. Run npm run -w @duya/agent-notebook build first.`,
  );
}

export function resolveNotebookHarness(
  options: { name?: string; program?: string; env?: Record<string, string> } = {},
): NotebookHarnessRegistration {
  const bin = resolveBuiltBin("./dist/engine/notebook-cli.js", "Notebook harness");
  return {
    name: options.name ?? DEFAULT_NOTEBOOK_HARNESS_NAME,
    spec: {
      type: "command",
      program: options.program ?? process.execPath,
      args: [bin],
      cwd: null,
      env: { ...(options.env ?? {}) },
    },
  };
}
