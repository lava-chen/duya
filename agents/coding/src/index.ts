import {
  runAgent,
  type ActorLifecycle,
  type AgentDefinition,
  type HarnessExtension,
  type RunAgentOptions,
  type SetupContext,
} from "@duya/harness";
import {
  createMcpExtension,
  loadSkills,
  type McpExtensionOptions,
} from "@duya/harness/kits";
import { runCodingCompaction } from "./context/compaction.js";
import {
  createQuestionExtension,
  type QuestionExtensionOptions,
} from "./extensions/question.js";
import {
  createSubagentExtension,
  type SubagentExtensionOptions,
} from "./extensions/subagents.js";
import {
  createTodoExtension,
  type TodoExtensionOptions,
} from "./extensions/todo.js";
import { createCodingActor, type CodingActorOptions } from "./loop/actor.js";
import {
  loadProjectRuleSnapshots,
  type CodingPromptCapabilities,
  type CodingPromptOptions,
} from "./prompt/index.js";
import {
  CODING_PROTOCOL_ID,
  CODING_TRAITS,
  type CodingControlState,
} from "./protocol.js";

export * from "./protocol.js";
export { createCodingTools, type CodingToolsOptions } from "./tools/index.js";
export {
  createQuestionExtension,
  type QuestionExtensionOptions,
  type QuestionOption,
  type QuestionPromptItem,
} from "./extensions/question.js";
export {
  createSubagentExtension,
  type SubagentExtensionOptions,
} from "./extensions/subagents.js";
export {
  createTodoExtension,
  type TodoExtensionOptions,
  type TodoItem,
  type TodoItemStatus,
} from "./extensions/todo.js";
export {
  createCodingActor,
  type CodingActorOptions,
  type CodingRuntimeNoticeProvider,
} from "./loop/actor.js";
export { buildCodingModelRequest } from "./context/prompt-builder.js";
export {
  buildCodingRuntimeEnv,
  buildRuntimeReminder,
  buildRuntimeReminders,
  formatRuntimeNotice,
  loadProjectRuleSnapshots,
  renderCodingSystemPrompt,
  renderCodingSystemPromptLayers,
  type CodingMemoryPromptConfig,
  type CodingMcpPromptConfig,
  type CodingProjectRuleSnapshot,
  type CodingPromptCapabilities,
  type CodingPromptEnvironment,
  type CodingPromptOptions,
  type CodingPromptRenderOptions,
  type CodingPromptSection,
  type CodingRuntimeNoticeInput,
  type CodingRuntimeReminderEvent,
  type CodingSelfDocsPromptConfig,
  type CodingSkillEntry,
  type CodingSubagentsPromptConfig,
  type CodingSurfaceModePromptConfig,
  type CodingSystemPromptLayers,
  type DuyaSurface,
} from "./prompt/index.js";
export {
  projectCodingMessages,
  type CodingProjectionOptions,
} from "./context/projector.js";
export {
  applyObservationMask,
  estimateViewTokens,
  planCodingCompaction,
  resolveCompactionPolicy,
  runCodingCompaction,
  runEpochCompaction,
  shouldCompactCodingWindow,
  type CodingCompactionDecision,
  type CodingCompactionPolicy,
} from "./context/compaction.js";

export {
  DEFAULT_CODING_HARNESS_NAME,
  resolveCodingAgentBin,
  resolveCodingAgentHarness,
  type CodingHarnessRegistration,
  type ResolveCodingAgentHarnessOptions,
} from "./registration.js";

export interface CodingAgentOptions extends CodingActorOptions {
  idleParkMs?: number;
  /** Discover Kernel-granted MCP capabilities. Default true. */
  enableMcp?: boolean;
  mcpOptions?: McpExtensionOptions;
  /** Mount `todo` extension (`todo_write`). Default true. */
  enableTodo?: boolean;
  todoOptions?: TodoExtensionOptions;
  /** Mount `question` extension (`ask_user`). Default true. */
  enableQuestion?: boolean;
  questionOptions?: QuestionExtensionOptions;
  /** Mount in-process subagent extension (`spawn_agent`). Default true. */
  enableSubagents?: boolean;
  subagentOptions?: SubagentExtensionOptions;
  extraExtensions?: HarnessExtension<CodingControlState>[];
}

/** @deprecated Use createCodingActor for a lifecycle, or createCodingAgentDefinition for a complete agent. */
export const createCodingAgent: (
  options?: CodingAgentOptions,
) => ActorLifecycle<CodingControlState> = createCodingActor;

export async function createCodingAgentDefinition(
  ctx: SetupContext<CodingControlState>,
  options: CodingAgentOptions = {},
): Promise<AgentDefinition<CodingControlState>> {
  const configModel =
    typeof ctx.config.modelProfile === "string" && ctx.config.modelProfile
      ? ctx.config.modelProfile
      : undefined;
  const modelProfile = options.modelProfile ?? configModel ?? "default";
  const configSystemPrompt =
    typeof ctx.config.systemPrompt === "string" && ctx.config.systemPrompt.trim().length > 0
      ? ctx.config.systemPrompt
      : undefined;

  const resolvedMcpOptions: McpExtensionOptions = {
    eagerServers: ["duya_app"],
    ...options.mcpOptions,
  };
  const enableTodo = options.enableTodo !== false;
  const enableQuestion = options.enableQuestion !== false;
  const enableSubagents = options.enableSubagents !== false;

  const [projectRules, skills, mcpExt] = await Promise.all([
    loadProjectRuleSnapshots(ctx.fs),
    loadSkills(ctx.fs),
    options.enableMcp !== false
      ? createMcpExtension<CodingControlState>(ctx.resources, resolvedMcpOptions)
      : Promise.resolve(null),
  ]);

  const hasMcpTools = Boolean(
    mcpExt && ((mcpExt.tools && mcpExt.tools.length > 0) || mcpExt.deferredCount > 0),
  );
  const baseCapabilities = options.prompt?.capabilities ?? {};
  const capabilities: CodingPromptCapabilities = {
    ...baseCapabilities,
    ...(baseCapabilities.skills !== undefined
      ? {}
      : skills.length > 0
        ? {
            skills: skills.map((s) => ({
              name: s.name,
              description: s.description,
              location: s.path,
            })),
          }
        : {}),
    ...(baseCapabilities.mcp !== undefined
      ? {}
      : hasMcpTools
        ? { mcp: { enabled: true, toolSearch: mcpExt?.hasToolSearch ?? false } }
        : {}),
    ...(baseCapabilities.subagents !== undefined
      ? {}
      : enableSubagents
        ? { subagents: { enabled: true, toolName: "spawn_agent" } }
        : {}),
  };

  const resolvedPrompt: CodingPromptOptions = {
    ...options.prompt,
    capabilities,
    ...(options.prompt?.projectRules !== undefined
      ? {}
      : projectRules.length > 0
        ? { projectRules }
        : {}),
  };

  const extensions: HarnessExtension<CodingControlState>[] = [
    ...(enableTodo ? [createTodoExtension<CodingControlState>(options.todoOptions)] : []),
    ...(enableQuestion ? [createQuestionExtension<CodingControlState>(options.questionOptions)] : []),
    ...(enableSubagents ? [createSubagentExtension<CodingControlState>(options.subagentOptions)] : []),
    ...(hasMcpTools && mcpExt ? [mcpExt] : []),
    ...(options.extraExtensions ?? []),
  ];

  return {
    protocol: CODING_PROTOCOL_ID,
    traits: [...CODING_TRAITS],
    strategy: createCodingActor({
      ...options,
      modelProfile,
      prompt: resolvedPrompt,
      // Explicit caller input wins over host config; either disables `prompt`.
      systemPrompt: options.systemPrompt ?? configSystemPrompt,
    }),
    extensions,
    commands: [{
      name: "compact",
      description: "Summarize the active coding context",
      async execute(_argument, rt) {
        const entries = await rt.readEntries({ stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null });
        const anchor = await runCodingCompaction(rt, entries, { policy: options.compaction });
        return anchor ? "Coding context compacted" : "No conversation to compact";
      },
    }],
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
