import { SETUP_GUIDE_STEPS, type SetupGuideStepId } from "./setup-guide-steps";
import { hasSetupGuideInteraction, type SetupGuideInteractionState } from "./setup-guide-storage";

export interface SetupGuideFacts {
  readonly connected: boolean;
  readonly connectionMode?: "embedded" | "external";
  readonly connectionAddress?: string;
  readonly accountCount: number;
  readonly profileCount: number;
  readonly modelCount: number;
  readonly rootSessionCount: number;
  readonly distinctWorkspaceCount: number;
  readonly hasForkedSession: boolean;
  readonly activeSessionId?: string;
  readonly mcpServerCount: number;
  readonly mcpToolCount: number;
  readonly remoteMcpAccountCount: number;
  readonly personalSkillCount: number;
  readonly totalSkillCount: number;
  readonly installedPluginCount: number;
  readonly enabledWorkbenchCount: number;
}

export interface SetupGuideProgress {
  readonly ready: boolean;
  readonly checking: boolean;
  readonly stepDone: Record<SetupGuideStepId, boolean>;
  readonly doneCount: number;
  readonly totalCount: number;
  readonly complete: boolean;
  readonly facts: SetupGuideFacts;
}

export function emptySetupGuideFacts(
  overrides?: Partial<SetupGuideFacts>,
): SetupGuideFacts {
  return {
    connected: false,
    accountCount: 0,
    profileCount: 0,
    modelCount: 0,
    rootSessionCount: 0,
    distinctWorkspaceCount: 0,
    hasForkedSession: false,
    mcpServerCount: 0,
    mcpToolCount: 0,
    remoteMcpAccountCount: 0,
    personalSkillCount: 0,
    totalSkillCount: 0,
    installedPluginCount: 0,
    enabledWorkbenchCount: 0,
    ...overrides,
  };
}

export function evaluateSetupGuideProgress({
  ready,
  checking,
  facts,
  interactions,
}: {
  ready: boolean;
  checking: boolean;
  facts: SetupGuideFacts;
  interactions: SetupGuideInteractionState;
}): SetupGuideProgress {
  const stepDone: Record<SetupGuideStepId, boolean> = {
    "connect-kernel": facts.connected,
    "configure-model": facts.accountCount > 0 || facts.profileCount > 0,
    "first-session": facts.rootSessionCount >= 1 || Boolean(facts.activeSessionId),
    "connect-tools": facts.mcpServerCount >= 1 || facts.remoteMcpAccountCount >= 1,
    "explore-skills": facts.personalSkillCount >= 1 || hasSetupGuideInteraction(interactions, "used-skill"),
    "multi-workspace": facts.rootSessionCount >= 2 || facts.distinctWorkspaceCount >= 2 || facts.hasForkedSession,
    "switch-harness": hasSetupGuideInteraction(interactions, "switched-harness") || facts.installedPluginCount >= 1,
  };

  const totalCount = SETUP_GUIDE_STEPS.length;
  const doneCount = SETUP_GUIDE_STEPS.filter((step) => stepDone[step.id]).length;

  return {
    ready,
    checking,
    stepDone,
    doneCount,
    totalCount,
    complete: doneCount >= totalCount,
    facts,
  };
}

export function shouldShowSetupGuideEntry({
  ready,
  complete,
  dismissed,
}: {
  ready: boolean;
  complete: boolean;
  dismissed: boolean;
}): boolean {
  return ready && !complete && !dismissed;
}

export function formatStepLiveStatus(
  stepId: SetupGuideStepId,
  facts: SetupGuideFacts,
  interactions: SetupGuideInteractionState,
  zh: boolean,
): string {
  const t = (en: string, cn: string) => (zh ? cn : en);
  switch (stepId) {
    case "connect-kernel":
      if (!facts.connected) return t("Kernel is offline.", "当前未连接到 Kernel。");
      if (facts.connectionMode === "external") {
        return t("Connected to external Kernel.", "已连接到外部 Kernel。");
      }
      return t("Connected to local Kernel.", "已连接到本地 Kernel。");

    case "configure-model":
      if (!facts.connected) return t("Connect to Kernel to inspect models.", "连接 Kernel 后可检测模型配置。");
      if (facts.accountCount === 0 && facts.profileCount === 0) {
        return t("No model accounts or profiles configured yet.", "暂未配置模型账户或自定义配置。");
      }
      return t(
        `Detected ${facts.accountCount} account(s), ${facts.profileCount} profile(s), ${facts.modelCount} catalog model(s).`,
        `已检测到 ${facts.accountCount} 个账户、${facts.profileCount} 个配置、${facts.modelCount} 个目录模型。`,
      );

    case "first-session":
      if (!facts.connected) return t("Connect to Kernel to inspect sessions.", "连接 Kernel 后可检测会话。");
      if (facts.rootSessionCount === 0 && !facts.activeSessionId) {
        return t("No root Agent sessions detected yet.", "暂未检测到已创建的根会话。");
      }
      return t(
        `Detected ${Math.max(facts.rootSessionCount, facts.activeSessionId ? 1 : 0)} root session(s).`,
        `已检测到 ${Math.max(facts.rootSessionCount, facts.activeSessionId ? 1 : 0)} 个根会话。`,
      );

    case "connect-tools":
      if (!facts.connected) return t("Connect to Kernel to inspect MCP tools.", "连接 Kernel 后可检测 MCP 工具。");
      if (facts.mcpServerCount === 0 && facts.remoteMcpAccountCount === 0) {
        return t("No mounted MCP servers or connected accounts yet.", "暂未检测到已挂载或已启用的 MCP 服务。");
      }
      return t(
        `Detected ${facts.mcpServerCount} MCP service(s) (${facts.mcpToolCount} tools), ${facts.remoteMcpAccountCount} connected account(s).`,
        `已检测到 ${facts.mcpServerCount} 个 MCP 服务（${facts.mcpToolCount} 个工具）、${facts.remoteMcpAccountCount} 个已连接账号。`,
      );

    case "explore-skills": {
      const interacted = hasSetupGuideInteraction(interactions, "used-skill");
      if (interacted) {
        return facts.personalSkillCount > 0
          ? t(
              `Skill workflow used · ${facts.personalSkillCount} personal skill(s) found.`,
              `已体验技能流程 · 检测到 ${facts.personalSkillCount} 个个人技能。`,
            )
          : t("Skill workflow used.", "已体验技能查看、启停或试用流程。");
      }
      if (facts.personalSkillCount > 0) {
        return t(
          `Detected ${facts.personalSkillCount} personal skill(s) (${facts.totalSkillCount} total).`,
          `已检测到 ${facts.personalSkillCount} 个个人技能（共 ${facts.totalSkillCount} 个技能）。`,
        );
      }
      return t(
        `No personal skills yet (${facts.totalSkillCount} plug-in skill(s) available).`,
        `暂无个人技能（当前可见 ${facts.totalSkillCount} 个插件技能）。`,
      );
    }

    case "multi-workspace": {
      const signals: string[] = [];
      signals.push(
        t(`${facts.rootSessionCount} root session(s)`, `${facts.rootSessionCount} 个根会话`),
      );
      if (facts.distinctWorkspaceCount > 0) {
        signals.push(
          t(`${facts.distinctWorkspaceCount} workspace(s)`, `${facts.distinctWorkspaceCount} 个工作区`),
        );
      }
      if (facts.hasForkedSession) {
        signals.push(t("fork detected", "已使用分叉"));
      }
      return facts.connected
        ? signals.join(" · ")
        : t("Connect to Kernel to inspect parallel sessions.", "连接 Kernel 后可检测多会话状态。");
    }

    case "switch-harness": {
      const switched = hasSetupGuideInteraction(interactions, "switched-harness");
      if (switched && facts.installedPluginCount > 0) {
        return t(
          `Switched workbenches · ${facts.installedPluginCount} installed plug-in(s).`,
          `已切换工作台 · 已安装 ${facts.installedPluginCount} 个外部插件。`,
        );
      }
      if (switched) {
        return t("Switched between workbenches.", "已在多个工作台间完成切换。");
      }
      if (facts.installedPluginCount > 0) {
        return t(
          `Detected ${facts.installedPluginCount} installed plug-in(s).`,
          `已检测到 ${facts.installedPluginCount} 个外部插件。`,
        );
      }
      return t(
        `${facts.enabledWorkbenchCount} enabled workbench(es) available.`,
        `当前有 ${facts.enabledWorkbenchCount} 个可用工作台，暂未切换或安装外部插件。`,
      );
    }
  }
}
