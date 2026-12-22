export type SetupGuideStepId =
  | "connect-kernel"
  | "configure-model"
  | "first-session"
  | "connect-tools"
  | "explore-skills"
  | "multi-workspace"
  | "switch-harness";

export type SetupGuideSectionId = "setup" | "workflows";

export type SetupGuideInteractionId = "used-skill" | "switched-harness";

export interface SetupGuideLocalizedText {
  readonly en: string;
  readonly zh: string;
}

export interface SetupGuideStepDefinition {
  readonly id: SetupGuideStepId;
  readonly section: SetupGuideSectionId;
  readonly title: SetupGuideLocalizedText;
  readonly summary: SetupGuideLocalizedText;
  readonly walkthrough: {
    readonly en: readonly string[];
    readonly zh: readonly string[];
  };
}

export interface SetupGuideSectionDefinition {
  readonly id: SetupGuideSectionId;
  readonly title: SetupGuideLocalizedText;
}

export const SETUP_GUIDE_SECTIONS: readonly SetupGuideSectionDefinition[] = [
  { id: "setup", title: { en: "Setup", zh: "基础配置" } },
  { id: "workflows", title: { en: "Core workflows", zh: "核心进阶" } },
];

export const SETUP_GUIDE_STEPS: readonly SetupGuideStepDefinition[] = [
  {
    id: "connect-kernel",
    section: "setup",
    title: { en: "Connect to Kernel", zh: "连接 Kernel" },
    summary: {
      en: "Duya runs every Agent session through the local or remote Rust Kernel so state, permissions, and history stay durable.",
      zh: "Duya 的所有 Agent 会话、权限与历史记录都由本地或远程 Rust Kernel 统一托管，确保状态持久可靠。",
    },
    walkthrough: {
      en: [
        "Desktop starts and attaches the embedded local Kernel automatically.",
        "Open Settings → Kernel to verify the connection status, restart the local process, or connect an external WSS Kernel.",
        "Use Actor diagnostics when you want to inspect raw Kernel records, grants, and usage.",
      ],
      zh: [
        "桌面端启动时会自动拉起并连接内置的本地 Kernel。",
        "可在「设置 → Kernel」查看连接状态、重启本地进程或接入外部 WSS Kernel。",
        "需要排查底层事件、授权与用量时，可打开 Actor 诊断视图。",
      ],
    },
  },
  {
    id: "configure-model",
    section: "setup",
    title: { en: "Configure a model", zh: "配置模型提供商" },
    summary: {
      en: "Connect at least one provider account or API key profile so Agents can run reasoning and tool calls.",
      zh: "至少连接一个模型提供商账户或 API Key 配置，Agent 才能开始推理与调用工具。",
    },
    walkthrough: {
      en: [
        "Open Settings → Models and select Add model.",
        "Choose a provider, enter your API key, and run Test connection before saving.",
        "Toggle which models appear in pickers directly from the model list.",
      ],
      zh: [
        "前往「设置 → 模型」，点击「加入模型」。",
        "选择提供商并填写 API Key，点击「测试连接」验证通过后保存。",
        "可在模型列表中按需开关各个模型是否在选择器中显示。",
      ],
    },
  },
  {
    id: "first-session",
    section: "setup",
    title: { en: "Start your first session", zh: "发起首次会话" },
    summary: {
      en: "Run a root Agent session in a workspace to see structured replies, file inspection, and approvals in action.",
      zh: "在工作区中发起一次根会话，体验结构化对话、文件读取与审批流。",
    },
    walkthrough: {
      en: [
        "Pick a local folder or start directly from the active Harness workbench.",
        "Send a short starter task, such as summarizing the current workspace layout.",
        "Watch live status and approval prompts appear inside the session rail.",
      ],
      zh: [
        "选择一个本地工作目录，或直接在当前 Harness 工作台中新建对话。",
        "发送一个轻量任务，例如让 Agent 梳理当前项目的目录结构。",
        "在会话侧栏查看实时执行状态、上下文用量与待审批操作。",
      ],
    },
  },
  {
    id: "connect-tools",
    section: "setup",
    title: { en: "Connect tools & MCP", zh: "连接 MCP 工具" },
    summary: {
      en: "Mount MCP servers or remote app connectors so Agents can access external services under Kernel permission grants.",
      zh: "挂载 MCP 服务或远程应用连接器，让 Agent 在 Kernel 授权边界内调用外部工具。",
    },
    walkthrough: {
      en: [
        "Open Settings → Plug-ins and switch to the MCP tab.",
        "Review mounted local services or connect a supported remote account.",
        "Inspect each server's discovered tools before enabling them for sessions.",
      ],
      zh: [
        "打开「设置 → 插件」并切换到 MCP 标签页。",
        "查看已挂载的本地服务，或登录连接支持的远程应用账号。",
        "展开服务即可检查可用工具列表，并按权限策略在会话中使用。",
      ],
    },
  },
  {
    id: "explore-skills",
    section: "workflows",
    title: { en: "Explore skills", zh: "体验技能 (Skills)" },
    summary: {
      en: "Skills bundle reusable instructions and workflows that extend your Agents without modifying core prompts.",
      zh: "Skills 将可复用的指令与工作流封装为模块，无需修改核心提示词即可扩展 Agent 能力。",
    },
    walkthrough: {
      en: [
        "Open Settings → Plug-ins and switch to the Skills tab.",
        "Open any personal, plug-in, or workspace skill to read its instructions.",
        "Toggle a skill on or off, or click Try skill to seed a conversation draft with it.",
      ],
      zh: [
        "打开「设置 → 插件」并切换到「技能」标签页。",
        "点开任意个人、插件或工作区技能，阅读其说明文档。",
        "按需启停技能，或点击「试用」将技能带入新的对话草稿。",
      ],
    },
  },
  {
    id: "multi-workspace",
    section: "workflows",
    title: { en: "Work across sessions", zh: "多会话并行协作" },
    summary: {
      en: "Run parallel root sessions, compare approaches with forked threads, or manage multiple workspaces side by side.",
      zh: "同时开启多个会话并行推进任务，或从历史节点分叉对比不同实现方案。",
    },
    walkthrough: {
      en: [
        "Create a second root session or open a different workspace folder.",
        "Use Fork on an existing conversation to explore an alternative approach safely.",
        "Switch quickly between active sessions using the sidebar and Back/Forward history.",
      ],
      zh: [
        "再新建一个会话，或在另一个项目目录中并行开展任务。",
        "在已有对话中使用「分叉 (Fork)」功能，安全尝试另一套方案。",
        "通过侧栏列表与标题栏的前进/后退按钮在不同会话间快速切换。",
      ],
    },
  },
  {
    id: "switch-harness",
    section: "workflows",
    title: { en: "Switch Harnesses or plug-ins", zh: "切换工作台或安装插件" },
    summary: {
      en: "Duya hosts multiple Harnesses and plug-in workbenches on the same Kernel so you can pick the right tool for each job.",
      zh: "Duya 在同一套 Kernel 上托管多种 Harness 与插件工作台，你可以按任务自由切换。",
    },
    walkthrough: {
      en: [
        "Open the Harness switcher at the bottom of the left sidebar.",
        "Switch to another enabled workbench (such as Notebook or Dreaming), or browse Plug-ins.",
        "Manage installed plug-ins and their declared permissions in Plugin Hub.",
      ],
      zh: [
        "点击左侧栏底部的 Harness 切换器。",
        "切换到另一个已启用的工作台（例如 Notebook 或 Dreaming），或浏览插件中心。",
        "在插件中心统一管理已安装插件及其声明的权限。",
      ],
    },
  },
];

export const SETUP_GUIDE_STEP_IDS: readonly SetupGuideStepId[] = SETUP_GUIDE_STEPS.map(
  (step) => step.id,
);

export function getSetupGuideStepsForSection(
  sectionId: SetupGuideSectionId,
): readonly SetupGuideStepDefinition[] {
  return SETUP_GUIDE_STEPS.filter((step) => step.section === sectionId);
}

export function getFirstIncompleteSetupStepId(
  stepDone: Partial<Record<SetupGuideStepId, boolean>>,
): SetupGuideStepId {
  const setupStep = getSetupGuideStepsForSection("setup").find((step) => !stepDone[step.id]);
  if (setupStep) return setupStep.id;
  const workflowStep = getSetupGuideStepsForSection("workflows").find((step) => !stepDone[step.id]);
  return workflowStep?.id ?? SETUP_GUIDE_STEPS[0]!.id;
}

export function getNextIncompleteSetupStepId(
  stepDone: Partial<Record<SetupGuideStepId, boolean>>,
  currentStepId: SetupGuideStepId,
): SetupGuideStepId | undefined {
  const next = SETUP_GUIDE_STEPS.find((step) => step.id !== currentStepId && !stepDone[step.id]);
  return next?.id;
}

export function isSetupGuideStepId(value: unknown): value is SetupGuideStepId {
  return typeof value === "string" && SETUP_GUIDE_STEP_IDS.includes(value as SetupGuideStepId);
}
