import type {
  AgentDefinition,
  ExecutionStrategy,
  HarnessExtension,
  SetupContext,
} from "../../extensions/types.js";
import { createTruncationExtension } from "../../kits/context/truncation.js";
import {
  createInstructionsExtension,
  loadInstructions,
} from "../../kits/instructions.js";
import { createReAct } from "../../kits/react.js";
import { createSkillsExtension, loadSkills } from "../../kits/skills.js";
import { createCodingTools } from "../../kits/tools/coding.js";
import { runAgent, type RunAgentOptions } from "../../runtime/index.js";
import {
  CODING_PROTOCOL_ID,
  CODING_TRAITS,
  type CodingControlState,
} from "./protocol.js";

export interface CodingAgentOptions {
  modelProfile?: string;
  systemPrompt?: string;
  defaultCwd?: string;
  maxSteps?: number;
  idleParkMs?: number;
  extraExtensions?: HarnessExtension<CodingControlState>[];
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
