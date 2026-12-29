import "./setup-guide.css";
import React, { useState } from "react";
import { IconButton } from "@duya/ui/primitives";
import {
  shouldShowSetupGuideEntry,
  type SetupGuideProgress,
} from "./setup-guide-progress";
import {
  getFirstIncompleteSetupStepId,
  type SetupGuideStepId,
} from "./setup-guide-steps";
import { SetupGuideProgressRing } from "./SetupGuideProgressRing";

export function SetupGuideSidebarEntry({
  progress,
  dismissed,
  active,
  zh,
  onOpen,
  onHide,
}: {
  progress: SetupGuideProgress;
  dismissed: boolean;
  active: boolean;
  zh: boolean;
  onOpen(stepId: SetupGuideStepId): void;
  onHide(): void;
}) {
  const t = (en: string, cn: string) => (zh ? cn : en);
  const visible = shouldShowSetupGuideEntry({
    ready: progress.ready,
    complete: progress.complete,
    dismissed,
  });

  // Preserve the last visible snapshot during brief re-probes so the sidebar entry never flickers.
  const [lastVisible, setLastVisible] = useState<SetupGuideProgress | null>(null);
  if (visible && lastVisible !== progress) {
    setLastVisible(progress);
  }
  const rendered = visible ? progress : !progress.ready && !dismissed && !progress.complete ? lastVisible : null;
  if (!rendered) return null;

  const firstIncomplete = getFirstIncompleteSetupStepId(rendered.stepDone);
  const progressLabel = zh
    ? `已完成 ${rendered.doneCount} / ${rendered.totalCount} 项`
    : `${rendered.doneCount} of ${rendered.totalCount} steps complete`;

  return (
    <div className="duya-setup-entry" data-duya-setup-guide-entry="">
      <button
        type="button"
        className="duya-setup-entry-trigger"
        data-contextual-tour-target="setup-guide-entry"
        aria-current={active ? "page" : undefined}
        onClick={() => onOpen(firstIncomplete)}
      >
        <SetupGuideProgressRing
          done={rendered.doneCount}
          total={rendered.totalCount}
          label={progressLabel}
        />
        <span className="duya-setup-entry-label">{t("Getting started", "新手引导")}</span>
        <span className="duya-setup-entry-count">
          {rendered.doneCount}/{rendered.totalCount}
        </span>
      </button>
      <span className="duya-setup-entry-hide">
        <IconButton
          icon="close"
          label={t("Hide checklist", "隐藏引导清单")}
          onClick={onHide}
        />
      </span>
    </div>
  );
}
