import { createCodeModeExtension } from "./extensions/code-mode/index.js";
import type { CodeModeLimits } from "./extensions/code-mode/types.js";
import { createCodingTools } from "./tools/index.js";
import { conversationHistoryProjection } from "./tools/conversation-history.js";
import { codingMentionResolvers } from "./mentions/index.js";
export type { CodingMentionResolver } from "./mentions/index.js";
import type { ConsumerBindingPlan } from "@duya/plugin";
import { discardStagedCompaction } from "./context/staged-compaction.js";
import { createGoalExtension } from "./extensions/goal.js";
import { createPlanExtension } from "./extensions/plan.js";
import { createRunawayGuardExtension } from "./extensions/runaway-guard.js";
import { createMcpInstallExtension } from "./extensions/mcp-install.js";
import {
  runAgent,
  type ActorLifecycle,
  type AgentDefinition,
  type HarnessExtension,
  type RunAgentOptions,
  type SetupContext,
} from "./shared.js";
import {
  createMcpExtension,
  loadSkills,
  DEFAULT_SKILLS_DIRS,
  type McpExtensionOptions,
} from "./kits/index.js";
import { loadDisabledSkillPaths, SKILL_PREFERENCES_MOUNT } from "./kits/skills.js";
import { resolveProfileBudget } from "./context/budget.js";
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
  renderCodingProjectRules,
  type CodingPromptCapabilities,
  type CodingPromptOptions,
} from "./prompt/index.js";
import {
  CODING_PERMISSION_STATE_ENTRY,
  CODING_PROTOCOL_ID,
  CODING_SELECT_MODEL_COMMAND,
  CODING_MODEL_PROFILE_ENTRY,
  CODING_TRAITS,
  normalizePermissionMode,
  parsePermissionRuleList,
  type CodingControlState,
  type CodingPermissionState,
} from "../protocol.js";
import { projectRulePathsForWorkspace } from "./prompt/project-rules.js";
import { codingPermissionCommand } from "../permissions.js";

export * from "../protocol.js";
export { MODEL_REQUEST, rebuildModelRequest, type DurableModelRequest } from "./context/durable-request.js";
export { createConversationHistoryTool } from "./tools/conversation-history.js";
export { createPlanExtension } from "./extensions/plan.js";
export { createCodingTools, type CodingToolsOptions } from "./tools/index.js";
export { RolePolicies, buildRoleGrants, defaultRolePolicies, type RolePolicy, type RoleRule } from "./subagents/roles.js";
export { recoverSubagentResult, type SubagentResult } from "./subagents/results.js";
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
  type CodingActorAdapter,
  type CodingRuntime,
  type CodingTool,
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

export interface CodingAgentOptions extends CodingActorOptions {
  idleParkMs?: number;
  /** Discover Kernel-granted MCP capabilities. Default true. */
  enableMcp?: boolean;
  /** Built-in read-only Code Mode is enabled for standard Coding sessions by default. */
  enableCodeMode?: boolean;
  codeModeLimits?: Partial<CodeModeLimits>;
  /** Mount turn-local runaway guard extension for standard Coding sessions. Default true. */
  enableRunawayGuard?: boolean;
  enableMcpInstall?: boolean;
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
  /** Resolved contract binding plan injected by the host (defaults to reading `AGENT_CONTRACT_BINDINGS`). */
  contractBindings?: ConsumerBindingPlan | null;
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
  const configuredMaxSteps = typeof ctx.config.maxSteps === "number" ? ctx.config.maxSteps : undefined;
  const configSystemPrompt =
    typeof ctx.config.systemPrompt === "string" && ctx.config.systemPrompt.trim().length > 0
      ? ctx.config.systemPrompt
      : undefined;
  const configReasoningEffort =
    ctx.config.reasoningEffort === "low" ||
    ctx.config.reasoningEffort === "medium" ||
    ctx.config.reasoningEffort === "high" ||
    ctx.config.reasoningEffort === "xhigh"
      ? ctx.config.reasoningEffort
      : undefined;
  let configPermissions: CodingPermissionState | undefined;
  if (ctx.config.initialPermissions && typeof ctx.config.initialPermissions === "object" && !Array.isArray(ctx.config.initialPermissions)) {
    const raw = ctx.config.initialPermissions as Record<string, unknown>;
    const mode = normalizePermissionMode(raw.mode);
    if (mode) {
      configPermissions = {
        mode,
        sessionRules: [],
        persistedRules: parsePermissionRuleList(raw.persistedRules),
      };
    }
  }

  const enableTodo = options.enableTodo !== false;
  const enableQuestion = options.enableQuestion !== false;
  const enableSubagents = options.enableSubagents !== false;
  const workspaceCwd = options.defaultCwd ?? ctx.workspace?.cwd ?? "/workspace";
  const workspaceRoots = [...new Set([workspaceCwd, ...(ctx.workspace?.roots.map(({ path }) => path) ?? [])])];
  const projectRulePaths =
    ctx.workspace || workspaceCwd !== "/workspace"
      ? projectRulePathsForWorkspace(workspaceCwd, workspaceRoots)
      : undefined;
  const skillDirs =
    ctx.workspace || workspaceCwd !== "/workspace"
      ? ["/agent/skills", ...workspaceRoots.flatMap((root) => [".duya/skills", ".agents/skills"].map(dir => `${root.replace(/\/$/, "")}/${dir}`))]
      : undefined;
  // Consume only explicitly mounted read-only Marketplace skill roots.
  const marketSkillDirs = ctx.mounts.filter(mount => mount.mode === "read_only" &&
    /^\/agent\/marketplace\/[a-z0-9-]+\.[a-z0-9-]+\/skills$/u.test(mount.virtual_path)).map(mount => mount.virtual_path);
  const personalSkills = ctx.mounts.some(mount => mount.mode === "read_only" && mount.virtual_path === "/agent/personal-skills");
  const resolvedOutputLimit =
    options.outputLimit?.artifactDir || options.outputLimit?.offloadDir || workspaceCwd === "/workspace"
      ? options.outputLimit
      : { ...options.outputLimit, artifactDir: `${workspaceCwd}/.duya/artifacts` };
  const hasSkillPreferences = ctx.mounts.some(mount =>
    mount.mode === "read_only" && mount.virtual_path === SKILL_PREFERENCES_MOUNT);
  const discoverSkills = async (fs: typeof ctx.fs) => loadSkills(
    fs,
    [...(skillDirs ?? DEFAULT_SKILLS_DIRS), ...(personalSkills ? ["/agent/personal-skills"] : []), ...marketSkillDirs],
    hasSkillPreferences ? await loadDisabledSkillPaths(fs) : undefined,
  );

  const mcpExt = options.enableMcp !== false
    ? await createMcpExtension<CodingControlState>(ctx.resources, {
        ...options.mcpOptions,
        deferInitialDiscovery: options.mcpOptions?.deferInitialDiscovery ?? true,
        disclosure: options.adapter ? "search-only" : options.mcpOptions?.disclosure ?? "hybrid",
      })
    : null;

  const baseCapabilities = options.prompt?.capabilities ?? {};
  const enableMcpInstall = mcpExt !== null && options.enableMcpInstall === true;
  const capabilities: CodingPromptCapabilities = {
    ...baseCapabilities,
    ...(baseCapabilities.mcp !== undefined
      ? { mcp: { ...baseCapabilities.mcp, installApproval: enableMcpInstall } }
      : mcpExt
        ? { mcp: { enabled: true, toolSearch: mcpExt.hasToolSearch, installApproval: enableMcpInstall } }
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
  };

  const contractPlan =
    options.contractBindings !== undefined
      ? options.contractBindings
      : process.env.AGENT_CONTRACT_BINDINGS?.trim()
        ? (await import("@duya/plugin")).readConsumerBindingPlanFromEnv()
        : null;
  const mergedSubagentOptions: SubagentExtensionOptions | undefined =
    options.subagentOptions || contractPlan
      ? {
          ...options.subagentOptions,
          slotBindings: {
            ...(contractPlan?.slots ?? {}),
            ...(options.subagentOptions?.slotBindings ?? {}),
          },
        }
      : undefined;

  const codeModeTools = !options.adapter && !options.tools && options.enableCodeMode !== false
    ? createCodingTools({ defaultCwd: workspaceCwd, includeSearchTools: options.includeSearchTools })
    : undefined;
  const extensions: HarnessExtension<CodingControlState>[] = [
    ...(codeModeTools ? [createCodeModeExtension(codeModeTools, options.codeModeLimits)] : []),
    ...(!options.adapter ? [createPlanExtension(), createGoalExtension()] : []),
    ...(!options.adapter && options.enableRunawayGuard !== false ? [createRunawayGuardExtension()] : []),
    ...(enableTodo ? [createTodoExtension<CodingControlState>(options.todoOptions)] : []),
    ...(enableQuestion ? [createQuestionExtension<CodingControlState>(options.questionOptions)] : []),
    ...(enableSubagents ? [createSubagentExtension<CodingControlState>(mergedSubagentOptions)] : []),
    ...(mcpExt ? [mcpExt] : []),
    ...(enableMcpInstall ? [createMcpInstallExtension<CodingControlState>()] : []),
    ...(options.extraExtensions ?? []),
  ];

  return {
    protocol: options.adapter?.identity?.protocol ?? CODING_PROTOCOL_ID,
    traits: [...(options.adapter?.identity?.traits ?? CODING_TRAITS)],
    strategy: createCodingActor({
      ...options,
      ...(codeModeTools ? { tools: codeModeTools } : {}),
      defaultCwd: workspaceCwd,
      mentionResolvers: [...codingMentionResolvers(rt => discoverSkills(rt.fs), mcpExt !== null, options.mcpOptions), ...(options.mentionResolvers ?? [])],
      ...(resolvedOutputLimit ? { outputLimit: resolvedOutputLimit } : {}),
      modelProfile,
      ...(options.initialReasoningEffort !== undefined
        ? { initialReasoningEffort: options.initialReasoningEffort }
        : configReasoningEffort !== undefined
          ? { initialReasoningEffort: configReasoningEffort }
          : {}),
      ...(options.initialPermissions !== undefined
        ? { initialPermissions: options.initialPermissions }
        : configPermissions !== undefined
          ? { initialPermissions: configPermissions }
          : {}),
      maxSteps: options.maxSteps ?? configuredMaxSteps,
      prompt: resolvedPrompt,
      promptRevision: options.promptRevision ?? (typeof ctx.config.promptRevision === "string" ? ctx.config.promptRevision : undefined),
      ...(options.prompt?.projectRules === undefined ? {
        loadProjectRules: async rt => {
          const rules = await loadProjectRuleSnapshots(rt.fs, projectRulePaths);
          return { text: renderCodingProjectRules(rules), paths: rules.map(rule => rule.path) };
        },
      } : {}),
      ...(baseCapabilities.skills === undefined ? {
        loadPromptSkills: async rt => (await discoverSkills(rt.fs)).map(skill => ({
          name: skill.name, description: skill.description, location: skill.path,
        })),
      } : {}),
      // Explicit caller input wins over host config; either disables `prompt`.
      systemPrompt: options.systemPrompt ?? configSystemPrompt,
    }),
    extensions,
    commands: [{
      ...codingPermissionCommand,
      async execute(argument, rt, message) {
        if (message.sender.kind !== "client") throw new Error("Only a client can switch permissions");
        const nextMode = normalizePermissionMode(argument.trim());
        if (!nextMode) throw new Error("Usage: /permission <ask|auto|full-pass>");
        const current = rt.state.permissions ?? { mode: "auto", sessionRules: [], persistedRules: [] };
        const nextPermissions: CodingPermissionState = { ...current, mode: nextMode };
        await rt.commit({
          controlState: { ...rt.state, permissions: nextPermissions },
          appendEntries: [{
            kind: CODING_PERMISSION_STATE_ENTRY,
            data: { kind: CODING_PERMISSION_STATE_ENTRY, state: nextPermissions },
          }],
        });
        return `Permission mode: ${nextMode}`;
      },
    }, {
      name: CODING_SELECT_MODEL_COMMAND,
      internal: true,
      description: "Use a saved model profile for this session",
      argument: "<profileId>",
      required: true,
      async execute(argument, rt, message) {
        if (message.sender.kind !== "client") throw new Error("Only a client can switch the session model");
        if (rt.state.activeTurnId || rt.state.delegatedTask) throw new Error("Finish the active task before switching models");
        const profileId = argument.trim();
        const resource = `/models/${profileId}`;
        if (!/^[a-z0-9_.:][a-z0-9_.:/-]{0,239}$/i.test(profileId) ||
            profileId.split("/").some(part => !part || part === "." || part === "..")) {
          throw new Error("Invalid model profile ID");
        }
        const available = await rt.resources.list(resource);
        if (!available.some(item => item.resource === resource && item.action === "complete")) {
          throw new Error(`Model profile "${profileId}" is not mounted or allowed for this session. If it was just saved, reopen TUI.`);
        }
        const changed = rt.state.modelProfile !== profileId;
        if (changed) await discardStagedCompaction(rt);
        await rt.commit({
          controlState: {
            ...rt.state,
            modelProfile: profileId,
            ...(changed ? { reasoningEffort: null } : {}),
          },
          appendEntries: [{ kind: CODING_MODEL_PROFILE_ENTRY,
            data: { kind: CODING_MODEL_PROFILE_ENTRY, profileId, reasoningReset: changed } }],
        });
        return `Model profile: ${profileId}`;
      },
    }, {
      name: "effort",
      description: "Set reasoning effort for this session",
      argument: "[default|low|medium|high|xhigh]",
      choices: ["default", "low", "medium", "high", "xhigh"].map((value) => ({ value, description: value === "default" ? "Use the model default" : `Use ${value} reasoning effort` })),
      async execute(argument, rt) {
        const level = argument.trim();
        if (!level) return `Reasoning effort: ${rt.state.reasoningEffort ?? "default"}`;
        const effort = level === "default" ? null : level as "low" | "medium" | "high" | "xhigh";
        await rt.commit({ controlState: { ...rt.state, reasoningEffort: effort } });
        return `Reasoning effort: ${level}. Unsupported models will report an error on the next request.`;
      },
    }, {
      name: "compact",
      description: "Summarize the active coding context",
      async execute(_argument, rt) {
        await discardStagedCompaction(rt);
        const entries = await rt.readEntries({ stopAtEntryId: rt.state.compactionAnchorId ?? rt.baseEntryId ?? null });
        const policy = await resolveProfileBudget(rt.resources, rt.state.modelProfile, options.compaction);
        const anchor = await runCodingCompaction(rt, entries, { policy, projection: conversationHistoryProjection(rt) });
        return anchor ? "Coding context compacted" : "No conversation to compact";
      },
    }],
    // The CLI gives each one-shot memory reader a private provider. Do not
    // leave the reader active after its turn for the normal interactive grace period.
    idleParkMs: ctx.workspace?.roots.length === 1 && ctx.workspace.roots[0]?.mode === "read_only" &&
      ctx.startupGrants?.some(grant => grant.policy === "allow" && grant.actions.includes("startup") &&
        /^\/ext\/memory-[a-f0-9]{32}\/project$/.test(grant.resource_pattern))
      ? Math.min(options.idleParkMs ?? 250, 250)
      : (options.idleParkMs ?? 300_000),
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

export type { RunAgentOptions, HarnessExtension } from "./shared.js";

export { createBashStatusTool, createBashStopTool, createBashWaitTool, normalizeBashReply } from "./tools/bash.js";
export { SHELL_USAGE_GUIDANCE } from "./prompt/shell-guidance.js";
export { READ_PAGE_BYTES, READ_TEXT_DESCRIPTION, readTextPage } from "./tools/read.js";

export { GREP_DESCRIPTION, GREP_PROPERTIES, searchWorkspace } from "./tools/grep.js";

export { EDIT_DESCRIPTION, EDIT_INPUT_SCHEMA, prepareVersionedEdit } from "./tools/edit.js";

export { WRITE_DESCRIPTION, WRITE_INPUT_SCHEMA, prepareWrite, writeConflict } from "./tools/write.js";
export { FILE_CHANGE_GUIDANCE } from "./prompt/file-change-guidance.js";
