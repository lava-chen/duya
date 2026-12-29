import "./setup-guide.css";
import React, { useEffect, useMemo, useState } from "react";
import { Button, Dialog } from "@duya/ui/primitives";
import { SetupGuideChecklist, type SetupGuideActions } from "./SetupGuideChecklist";
import type { SetupGuideProgress } from "./setup-guide-progress";
import {
  getFirstIncompleteSetupStepId,
  type SetupGuideStepId,
} from "./setup-guide-steps";
import type { SetupGuideInteractionState } from "./setup-guide-storage";

export function SetupGuideModal({
  requestedStepId,
  progress,
  interactions,
  sidebarDismissed,
  zh,
  onClose,
  onHideFromSidebar,
  onRefresh,
  actions,
}: {
  requestedStepId?: SetupGuideStepId;
  progress: SetupGuideProgress;
  interactions: SetupGuideInteractionState;
  sidebarDismissed: boolean;
  zh: boolean;
  onClose(): void;
  onHideFromSidebar(): void;
  onRefresh(): void;
  actions: SetupGuideActions;
}) {
  const t = (en: string, cn: string) => (zh ? cn : en);
  const [userSelected, setUserSelected] = useState(Boolean(requestedStepId));
  const [activeStepId, setActiveStepId] = useState<SetupGuideStepId>(
    () => requestedStepId ?? getFirstIncompleteSetupStepId(progress.stepDone),
  );

  // Follow the first incomplete step until the user manually picks a row.
  useEffect(() => {
    if (userSelected) return;
    setActiveStepId(requestedStepId ?? getFirstIncompleteSetupStepId(progress.stepDone));
  }, [requestedStepId, progress.stepDone, userSelected]);

  const handleSelectStep = (id: SetupGuideStepId) => {
    setUserSelected(true);
    setActiveStepId(id);
  };

  // Close the modal before executing navigation actions so the target view is immediately visible.
  const wrappedActions = useMemo<SetupGuideActions>(
    () => ({
      ...actions,
      openSettings: (section) => {
        onClose();
        actions.openSettings(section);
      },
      openPluginCenter: (category) => {
        onClose();
        actions.openPluginCenter(category);
      },
      openDiagnostics: actions.openDiagnostics
        ? () => {
            onClose();
            actions.openDiagnostics!();
          }
        : undefined,
      startGuidedPrompt: actions.startGuidedPrompt
        ? () => {
            onClose();
            actions.startGuidedPrompt!();
          }
        : undefined,
      openWorkbench: (pluginId) => {
        onClose();
        actions.openWorkbench(pluginId);
      },
    }),
    [actions, onClose],
  );

  const handleHideChecklist = () => {
    onHideFromSidebar();
    onClose();
  };

  return (
    <Dialog
      title={t("Getting started", "新手引导")}
      className="duya-setup-dialog"
      onClose={onClose}
      closeLabel={t("Close dialog", "关闭弹窗")}
      trailing={
        <div className="duya-setup-dialog-trailing">
          <span className="duya-setup-dialog-progress">
            {progress.doneCount}/{progress.totalCount}
          </span>
          {!sidebarDismissed && (
            <Button tone="quiet" onClick={handleHideChecklist}>
              {t("Hide checklist", "隐藏清单")}
            </Button>
          )}
        </div>
      }
    >
      <div className="duya-setup-dialog-body">
        <SetupGuideChecklist
          layout="modal"
          progress={progress}
          interactions={interactions}
          activeStepId={activeStepId}
          onSelectStep={handleSelectStep}
          onRefresh={onRefresh}
          zh={zh}
          actions={wrappedActions}
        />
      </div>
    </Dialog>
  );
}
