import "./setup-guide.css";
import React from "react";
import { Button, Icon } from "@duya/ui/primitives";
import type { SettingsSection } from "../settings";
import {
  formatStepLiveStatus,
  type SetupGuideProgress,
} from "./setup-guide-progress";
import {
  SETUP_GUIDE_SECTIONS,
  SETUP_GUIDE_STEPS,
  getNextIncompleteSetupStepId,
  getSetupGuideStepsForSection,
  type SetupGuideStepDefinition,
  type SetupGuideStepId,
} from "./setup-guide-steps";
import type { SetupGuideInteractionState } from "./setup-guide-storage";

export interface SetupGuideActions {
  openSettings(section: SettingsSection): void;
  openPluginCenter(category: "plugins" | "mcp" | "skills"): void;
  openDiagnostics?: () => void;
  startGuidedPrompt?: () => void;
  openWorkbench(pluginId: string): void;
  readonly alternateWorkbenches: readonly { readonly id: string; readonly name: string }[];
  readonly defaultWorkbenchId?: string;
}

function StepBadge({ done, ordinal }: { done: boolean; ordinal: number }) {
  return (
    <span className="duya-setup-badge" data-done={done ? "true" : undefined} aria-hidden="true">
      {done ? <Icon name="check" size="sm" /> : ordinal}
    </span>
  );
}

function StepActions({
  step,
  progress,
  zh,
  actions,
  onSelectStep,
}: {
  step: SetupGuideStepDefinition;
  progress: SetupGuideProgress;
  zh: boolean;
  actions: SetupGuideActions;
  onSelectStep(id: SetupGuideStepId): void;
}) {
  const t = (en: string, cn: string) => (zh ? cn : en);
  const done = progress.stepDone[step.id];
  const nextIncomplete = done ? getNextIncompleteSetupStepId(progress.stepDone, step.id) : undefined;
  const primaryActions: React.ReactNode[] = [];

  switch (step.id) {
    case "connect-kernel":
      primaryActions.push(
        <Button key="kernel" tone={done ? undefined : "primary"} onClick={() => actions.openSettings("kernel")}>
          <Icon name="kernel" size="sm" />
          {t("Open Kernel settings", "打开 Kernel 设置")}
        </Button>,
      );
      if (actions.openDiagnostics) {
        primaryActions.push(
          <Button key="diag" onClick={actions.openDiagnostics}>
            {t("Open diagnostics", "打开诊断")}
          </Button>,
        );
      }
      break;

    case "configure-model":
      primaryActions.push(
        <Button key="models" tone={done ? undefined : "primary"} onClick={() => actions.openSettings("models")}>
          <Icon name="models" size="sm" />
          {t("Open Model settings", "打开模型设置")}
        </Button>,
      );
      break;

    case "first-session":
      if (actions.startGuidedPrompt) {
        primaryActions.push(
          <Button key="prompt" tone={done ? undefined : "primary"} onClick={actions.startGuidedPrompt}>
            <Icon name="chat" size="sm" />
            {t("Try guided prompt", "发送引导任务")}
          </Button>,
        );
      }
      if (actions.defaultWorkbenchId) {
        primaryActions.push(
          <Button
            key="wb"
            tone={done || actions.startGuidedPrompt ? undefined : "primary"}
            onClick={() => actions.openWorkbench(actions.defaultWorkbenchId!)}
          >
            {t("Open workbench", "打开工作台")}
          </Button>,
        );
      }
      break;

    case "connect-tools":
      primaryActions.push(
        <Button key="mcp" tone={done ? undefined : "primary"} onClick={() => actions.openPluginCenter("mcp")}>
          <Icon name="plugin" size="sm" />
          {t("Open MCP settings", "打开 MCP 管理")}
        </Button>,
      );
      break;

    case "explore-skills":
      primaryActions.push(
        <Button key="skills" tone={done ? undefined : "primary"} onClick={() => actions.openPluginCenter("skills")}>
          <Icon name="plugin" size="sm" />
          {t("Open Skills", "打开技能列表")}
        </Button>,
      );
      break;

    case "multi-workspace":
      if (actions.startGuidedPrompt) {
        primaryActions.push(
          <Button key="new" tone={done ? undefined : "primary"} onClick={actions.startGuidedPrompt}>
            <Icon name="plus" size="sm" />
            {t("Start another session", "再开一个会话")}
          </Button>,
        );
      } else if (actions.defaultWorkbenchId) {
        primaryActions.push(
          <Button key="wb" tone={done ? undefined : "primary"} onClick={() => actions.openWorkbench(actions.defaultWorkbenchId!)}>
            {t("Open workbench", "打开工作台")}
          </Button>,
        );
      }
      break;

    case "switch-harness": {
      const firstAlternate = actions.alternateWorkbenches[0];
      if (firstAlternate) {
        primaryActions.push(
          <Button
            key="switch"
            tone={done ? undefined : "primary"}
            onClick={() => actions.openWorkbench(firstAlternate.id)}
          >
            {zh ? `切换到 ${firstAlternate.name}` : `Open ${firstAlternate.name}`}
          </Button>,
        );
      }
      primaryActions.push(
        <Button
          key="plugins"
          tone={done || firstAlternate ? undefined : "primary"}
          onClick={() => actions.openPluginCenter("plugins")}
        >
          <Icon name="hub" size="sm" />
          {t("Browse Plugin Hub", "浏览插件中心")}
        </Button>,
      );
      break;
    }
  }

  return (
    <div className="duya-setup-actions">
      {primaryActions}
      {nextIncomplete && (
        <Button tone="primary" onClick={() => onSelectStep(nextIncomplete)}>
          {t("Next step", "下一项")}
          <Icon name="arrowRight" size="sm" />
        </Button>
      )}
    </div>
  );
}

export function SetupGuideChecklist({
  progress,
  interactions,
  activeStepId,
  onSelectStep,
  onRefresh,
  zh,
  actions,
  layout = "modal",
}: {
  progress: SetupGuideProgress;
  interactions: SetupGuideInteractionState;
  activeStepId: SetupGuideStepId;
  onSelectStep(id: SetupGuideStepId): void;
  onRefresh(): void;
  zh: boolean;
  actions: SetupGuideActions;
  layout?: "modal" | "embedded";
}) {
  const t = (en: string, cn: string) => (zh ? cn : en);
  const lang = zh ? "zh" : "en";
  const activeStep = SETUP_GUIDE_STEPS.find((step) => step.id === activeStepId) ?? SETUP_GUIDE_STEPS[0]!;
  const activeDone = progress.stepDone[activeStep.id];
  const liveStatus = formatStepLiveStatus(activeStep.id, progress.facts, interactions, zh);

  let ordinalCounter = 1;

  return (
    <div
      className={
        layout === "embedded"
          ? "duya-setup-checklist duya-setup-checklist--embedded"
          : "duya-setup-checklist"
      }
    >
      <nav className="duya-setup-rail" aria-label={t("Onboarding steps", "新手引导步骤")}>
        {SETUP_GUIDE_SECTIONS.map((section) => {
          const steps = getSetupGuideStepsForSection(section.id);
          const doneCount = steps.filter((step) => progress.stepDone[step.id]).length;
          return (
            <section className="duya-setup-section" key={section.id}>
              <div className="duya-setup-section-header">
                <h3>{section.title[lang]}</h3>
                <span className="duya-setup-section-count">
                  {doneCount}/{steps.length}
                </span>
              </div>
              {steps.map((step) => {
                const ordinal = ordinalCounter++;
                const done = progress.stepDone[step.id];
                const active = step.id === activeStep.id;
                return (
                  <button
                    key={step.id}
                    type="button"
                    className="duya-setup-step-row"
                    data-done={done ? "true" : undefined}
                    aria-current={active ? "step" : undefined}
                    onClick={() => onSelectStep(step.id)}
                  >
                    <StepBadge done={done} ordinal={ordinal} />
                    <span className="duya-setup-step-title">{step.title[lang]}</span>
                  </button>
                );
              })}
            </section>
          );
        })}
      </nav>

      <section className="duya-setup-detail" aria-label={activeStep.title[lang]}>
        <div className="duya-setup-detail-header">
          <h3>{activeStep.title[lang]}</h3>
          {activeDone && (
            <span className="duya-setup-done-pill">
              <Icon name="check" size="sm" />
              {t("Done", "已完成")}
            </span>
          )}
        </div>

        <p className="duya-setup-summary">{activeStep.summary[lang]}</p>

        <div className="duya-setup-status-card" role="status">
          <div className="duya-setup-status-copy">
            <span
              className="duya-setup-status-dot"
              data-done={activeDone ? "true" : undefined}
              aria-hidden="true"
            />
            <span>{liveStatus}</span>
          </div>
          <Button
            className="duya-setup-recheck"
            tone="quiet"
            disabled={progress.checking}
            onClick={onRefresh}
          >
            <Icon name="refresh" size="sm" />
            {progress.checking ? t("Checking…", "检测中…") : t("Recheck", "重新检测")}
          </Button>
        </div>

        <div className="duya-setup-walkthrough-block">
          <h4>{t("How to complete", "操作步骤")}</h4>
          <ol className="duya-setup-walkthrough">
            {activeStep.walkthrough[lang].map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ol>
        </div>

        <StepActions
          step={activeStep}
          progress={progress}
          zh={zh}
          actions={actions}
          onSelectStep={onSelectStep}
        />
      </section>
    </div>
  );
}
