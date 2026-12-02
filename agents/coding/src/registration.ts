import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_CODING_HARNESS_NAME = "duya-coding" as const;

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
  program?: string;
}

/**
 * Resolves the built `duya-agent-coding` executable entrypoint relative to this package.
 * Works identically when installed from npm (`dist/registration.js` -> `dist/duya-agent-coding.js`) and
 * when running tests against TypeScript source (`src/registration.ts` -> `dist/duya-agent-coding.js`).
 */
export function resolveCodingAgentBin(): string {
  const sibling = fileURLToPath(new URL("./duya-agent-coding.js", import.meta.url));
  if (fs.existsSync(sibling)) return sibling;
  const built = fileURLToPath(new URL("../dist/duya-agent-coding.js", import.meta.url));
  if (fs.existsSync(built)) return built;
  throw new Error(
    `Could not locate built @duya/agent-coding duya-agent-coding.js; checked: ${sibling}, ${built}`,
  );
}

/**
 * Builds the Kernel harness registration spec for `@duya/agent-coding`.
 */
export function resolveCodingAgentHarness(
  options: ResolveCodingAgentHarnessOptions = {},
): CodingHarnessRegistration {
  const args = [resolveCodingAgentBin()];
  if (options.modelProfile) {
    args.push("--model", options.modelProfile);
  }
  if (options.idleMs !== undefined) {
    args.push("--idle-ms", String(options.idleMs));
  }
  return {
    name: options.name ?? DEFAULT_CODING_HARNESS_NAME,
    spec: {
      type: "command",
      program: options.program ?? process.execPath,
      args,
      cwd: null,
      env: {},
    },
  };
}
