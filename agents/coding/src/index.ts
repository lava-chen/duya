import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  AgentDefinition,
  ExecutionStrategy,
  HarnessExtension,
  SetupContext,
} from "@duya/harness/extensions";
import { createTruncationExtension } from "@duya/harness/kits/context/truncation";
import {
  createInstructionsExtension,
  loadInstructions,
} from "@duya/harness/kits/instructions";
import { createReAct } from "@duya/harness/kits/react";
import { createSkillsExtension, loadSkills } from "@duya/harness/kits/skills";
import { createCodingTools } from "@duya/harness/kits/tools/coding";
import { runAgent, type RunAgentOptions } from "@duya/harness/runtime";
import {
  CODING_PROTOCOL_ID,
  CODING_TRAITS,
  type CodingControlState,
} from "./protocol.js";

export * from "./protocol.js";

export const DEFAULT_CODING_HARNESS_NAME = "duya-coding" as const;

export interface CodingAgentOptions {
  modelProfile?: string;
  systemPrompt?: string;
  defaultCwd?: string;
  maxSteps?: number;
  idleParkMs?: number;
  extraExtensions?: HarnessExtension<CodingControlState>[];
}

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

const DEFAULT_CODING_SYSTEM_PROMPT = [
  "You are Duya, a local-first coding assistant running inside a capability-confined sandbox.",
  "Your workspace is mounted at /workspace. Always use mounted paths (e.g. /workspace/...).",
  "Prefer read and edit (atomic ETag CAS) for modifying existing files; use write for new files and bash for verification.",
].join(" ");

export function createCodingAgent(
  options: CodingAgentOptions = {},
): ExecutionStrategy<CodingControlState> {
  const tools = createCodingTools({ defaultCwd: options.defaultCwd ?? "/workspace" });
  return createReAct<CodingControlState>({
    protocol: CODING_PROTOCOL_ID,
    traits: [...CODING_TRAITS],
    modelProfile: options.modelProfile ?? "default",
    systemPrompt: options.systemPrompt ?? DEFAULT_CODING_SYSTEM_PROMPT,
    tools,
    maxSteps: options.maxSteps,
  });
}

export async function createCodingAgentDefinition(
  ctx: SetupContext<CodingControlState>,
  options: CodingAgentOptions = {},
): Promise<AgentDefinition<CodingControlState>> {
  const configModel =
    typeof ctx.config.modelProfile === "string" && ctx.config.modelProfile
      ? ctx.config.modelProfile
      : undefined;
  const modelProfile = options.modelProfile ?? configModel ?? "default";

  const [instructions, skills] = await Promise.all([
    loadInstructions(ctx.fs),
    loadSkills(ctx.fs),
  ]);

  const extensions: HarnessExtension<CodingControlState>[] = [
    createTruncationExtension<CodingControlState>(),
    ...(instructions.length > 0
      ? [createInstructionsExtension<CodingControlState>(instructions)]
      : []),
    ...(skills.length > 0
      ? [createSkillsExtension<CodingControlState>(skills)]
      : []),
    ...(options.extraExtensions ?? []),
  ];

  return {
    protocol: CODING_PROTOCOL_ID,
    traits: [...CODING_TRAITS],
    strategy: createCodingAgent({
      ...options,
      modelProfile,
    }),
    extensions,
    idleParkMs: options.idleParkMs,
  };
}

export function runCodingAgent(
  options: CodingAgentOptions & RunAgentOptions = {},
): Promise<void> {
  return runAgent<CodingControlState>(
    (ctx) => createCodingAgentDefinition(ctx, options),
    options,
  );
}

/**
 * Resolves the built `duya-agent-coding` executable entrypoint relative to this package.
 * Works identically when installed from npm (`dist/index.js` -> `dist/duya-agent-coding.js`) and
 * when running tests against TypeScript source (`src/index.ts` -> `dist/duya-agent-coding.js`).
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
