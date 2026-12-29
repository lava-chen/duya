import "./setup-guide.css";
import React, { useState } from "react";
import { Button } from "@duya/ui/primitives";
import { SettingsLayout } from "@duya/ui/settings";
import { SetupGuideChecklist, type SetupGuideActions } from "./SetupGuideChecklist";
import { SetupGuideProgressRing } from "./SetupGuideProgressRing";
import type { SetupGuideProgress } from "./setup-guide-progress";
import {
  getFirstIncompleteSetupStepId,
  type SetupGuideStepId,
} from "./setup-guide-steps";
import type { SetupGuideInteractionState } from "./setup-guide-storage";

export function SetupGuideSettingsView({
  progress,
  interactions,
  sidebarDismissed,
  zh,
  onRestoreSidebar,
  onRefresh,
  actions,
}: {
  progress: SetupGuideProgress;
  interactions: SetupGuideInteractionState;
  sidebarDismissed: boolean;
  zh: boolean;
  onRestoreSidebar(): void;
  onRefresh(): void;
  actions: SetupGuideActions;
}) {
  const t = (en: string, cn: string) => (zh ? cn : en);
  const [selectedStepId, setSelectedStepId] = useState<SetupGuideStepId | null>(null);
  const activeStepId = selectedStepId ?? getFirstIncompleteSetupStepId(progress.stepDone);
  const progressLabel = zh
    ? `已完成 ${progress.doneCount} / ${progress.totalCount} 项`
    : `${progress.doneCount} of ${progress.totalCount} steps complete`;

  return (
    <SettingsLayout title={t("Getting started", "新手引导")}>
      <div className="duya-setup-settings-toolbar">
        <span className="duya-setup-settings-summary">
          <SetupGuideProgressRing
            done={progress.doneCount}
            total={progress.totalCount}
            label={progressLabel}
          />
          <span>{progressLabel}</span>
        </span>
        {sidebarDismissed && !progress.complete && (
          <Button onClick={onRestoreSidebar}>
            {t("Show in sidebar", "在侧栏显示")}
          </Button>
        )}
      </div>
      <SetupGuideChecklist
        layout="embedded"
        progress={progress}
        interactions={interactions}
        activeStepId={activeStepId}
        onSelectStep={setSelectedStepId}
        onRefresh={onRefresh}
        zh={zh}
        actions={actions}
      />
    </SettingsLayout>
  );
}
