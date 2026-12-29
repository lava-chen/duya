import type { SetupGuideProgress } from "./setup-guide-progress";
import type { SetupGuideLocalizedText, SetupGuideStepId } from "./setup-guide-steps";

export type ContextualTourId =
  | "models-setup"
  | "kernel-overview"
  | "mcp-tools"
  | "skills-explore"
  | "harness-switch"
  | "setup-guide-entry";

export type ContextualTourPlacement = "top" | "bottom" | "left" | "right";

export interface ContextualTourStep {
  readonly id: string;
  readonly target: string;
  readonly placement: ContextualTourPlacement;
  readonly title: SetupGuideLocalizedText;
  readonly body: SetupGuideLocalizedText;
}

export interface ContextualTourDefinition {
  readonly id: ContextualTourId;
  readonly linkedStepId?: SetupGuideStepId;
  readonly passiveStartup?: boolean;
  readonly steps: readonly ContextualTourStep[];
}

export const CONTEXTUAL_TOURS: readonly ContextualTourDefinition[] = [
  {
    id: "models-setup",
    linkedStepId: "configure-model",
    steps: [
      {
        id: "add-model",
        target: "models-add-button",
        placement: "bottom",
        title: { en: "Add your first model", zh: "添加你的第一个模型" },
        body: {
          en: "Connect a provider API key or custom endpoint here.",
          zh: "点击此处连接提供商 API Key 或自定义接口。",
        },
      },
    ],
  },
  {
    id: "kernel-overview",
    linkedStepId: "connect-kernel",
    steps: [
      {
        id: "open-diagnostics",
        target: "kernel-diagnostics",
        placement: "left",
        title: { en: "Inspect Kernel diagnostics", zh: "查看 Kernel 诊断" },
        body: {
          en: "Open diagnostics to check live actors, grants, and usage.",
          zh: "打开诊断视图以检查实时 Actor、授权与用量。",
        },
      },
    ],
  },
  {
    id: "mcp-tools",
    linkedStepId: "connect-tools",
    steps: [
      {
        id: "mcp-tab",
        target: "plugin-hub-mcp",
        placement: "bottom",
        title: { en: "Manage MCP tools", zh: "管理 MCP 工具" },
        body: {
          en: "Review mounted services, remote apps, and discovered tools.",
          zh: "在这里查看已挂载服务、远程应用与可用工具。",
        },
      },
    ],
  },
  {
    id: "skills-explore",
    linkedStepId: "explore-skills",
    steps: [
      {
        id: "skills-tab",
        target: "plugin-hub-skills",
        placement: "bottom",
        title: { en: "Explore Skills", zh: "探索技能" },
        body: {
          en: "Open any skill to read its instructions, toggle it, or try it in chat.",
          zh: "打开任意技能查看说明、启停或带入新对话试用。",
        },
      },
    ],
  },
  {
    id: "harness-switch",
    linkedStepId: "switch-harness",
    steps: [
      {
        id: "harness-switcher",
        target: "harness-switcher",
        placement: "top",
        title: { en: "Switch Harnesses", zh: "切换 Harness" },
        body: {
          en: "Move between enabled workbenches from the bottom of the sidebar.",
          zh: "在左侧栏底部随时切换不同的已启用工作台。",
        },
      },
      {
        id: "settings-button",
        target: "settings-button",
        placement: "top",
        title: { en: "Manage plug-ins & settings", zh: "打开设置与插件" },
        body: {
          en: "Open Settings to configure models, Kernel, and installed plug-ins.",
          zh: "点击这里配置模型、Kernel 连接和已安装的插件。",
        },
      },
    ],
  },
  {
    id: "setup-guide-entry",
    passiveStartup: true,
    steps: [
      {
        id: "entry",
        target: "setup-guide-entry",
        placement: "right",
        title: { en: "Setup checklist", zh: "新手引导清单" },
        body: {
          en: "Open Getting started anytime to finish configuring Duya.",
          zh: "随时点击这里打开引导，完成 Duya 的基础配置。",
        },
      },
    ],
  },
];

const TOUR_MAP = new Map<ContextualTourId, ContextualTourDefinition>(
  CONTEXTUAL_TOURS.map((tour) => [tour.id, tour]),
);

export function contextualTourSelector(target: string): string {
  return `[data-contextual-tour-target="${target}"]`;
}

export function getContextualTour(id: ContextualTourId): ContextualTourDefinition {
  const tour = TOUR_MAP.get(id);
  if (!tour) {
    throw new Error(`Unknown contextual tour: ${id}`);
  }
  return tour;
}

export type StartupContextualTourDecision =
  | { readonly kind: "open"; readonly tourId: ContextualTourId }
  | { readonly kind: "skip" };

export function decideStartupContextualTour(input: {
  readonly progress: Pick<SetupGuideProgress, "ready" | "complete">;
  readonly sidebarDismissed: boolean;
  readonly seenTours: readonly string[];
  readonly promptedThisSession: boolean;
  readonly activeTourId: ContextualTourId | null;
  readonly modalOpen: boolean;
  readonly settingsOpen: boolean;
}): StartupContextualTourDecision {
  if (!input.progress.ready || input.progress.complete) {
    return { kind: "skip" };
  }
  if (
    input.sidebarDismissed ||
    input.promptedThisSession ||
    input.activeTourId !== null ||
    input.modalOpen ||
    input.settingsOpen
  ) {
    return { kind: "skip" };
  }
  if (input.seenTours.includes("setup-guide-entry")) {
    return { kind: "skip" };
  }
  return { kind: "open", tourId: "setup-guide-entry" };
}

function findVisibleTourTarget(selector: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const candidate = document.querySelector(selector);
  if (!(candidate instanceof HTMLElement)) return null;
  if (candidate.closest("[hidden]") !== null) return null;
  return candidate;
}

export function requestContextualTourWhenReady({
  targetSelector,
  onReady,
  onTimeout,
  maxAttempts = 20,
  retryDelayMs = 80,
}: {
  readonly targetSelector: string;
  readonly onReady: (element: HTMLElement) => void;
  readonly onTimeout?: () => void;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
}): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;

  const limit = Math.max(1, maxAttempts);

  const check = () => {
    if (cancelled) return;
    attempts += 1;
    const target = findVisibleTourTarget(targetSelector);
    if (target) {
      onReady(target);
      return;
    }
    if (attempts >= limit) {
      onTimeout?.();
      return;
    }
    timer = setTimeout(check, retryDelayMs);
  };

  check();

  return () => {
    cancelled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}
