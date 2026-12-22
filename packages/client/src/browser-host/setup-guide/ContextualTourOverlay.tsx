import "./setup-guide.css";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, IconButton } from "@duya/ui/primitives";
import {
  contextualTourSelector,
  requestContextualTourWhenReady,
  type ContextualTourDefinition,
  type ContextualTourPlacement,
} from "./contextual-tours";

const VIEWPORT_GUTTER = 12;
const CALLOUT_OFFSET = 10;
const RING_PAD = 4;
const FALLBACK_WIDTH = 288;
const FALLBACK_HEIGHT = 136;

interface RectBox {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

interface PositionedCallout {
  readonly top: number;
  readonly left: number;
  readonly placement: ContextualTourPlacement;
  readonly ring: RectBox | null;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function flipPlacement(placement: ContextualTourPlacement): ContextualTourPlacement {
  switch (placement) {
    case "top": return "bottom";
    case "bottom": return "top";
    case "left": return "right";
    case "right": return "left";
  }
}

function computePositionFor(
  placement: ContextualTourPlacement,
  target: DOMRect,
  calloutWidth: number,
  calloutHeight: number,
): { top: number; left: number; overflows: boolean } {
  const vw = typeof window === "undefined" ? 1024 : window.innerWidth;
  const vh = typeof window === "undefined" ? 768 : window.innerHeight;

  let top = 0;
  let left = 0;
  let overflows = false;

  switch (placement) {
    case "top":
      top = target.top - CALLOUT_OFFSET - calloutHeight;
      left = target.left + target.width / 2 - calloutWidth / 2;
      overflows = top < VIEWPORT_GUTTER;
      break;
    case "bottom":
      top = target.bottom + CALLOUT_OFFSET;
      left = target.left + target.width / 2 - calloutWidth / 2;
      overflows = top + calloutHeight > vh - VIEWPORT_GUTTER;
      break;
    case "left":
      top = target.top + target.height / 2 - calloutHeight / 2;
      left = target.left - CALLOUT_OFFSET - calloutWidth;
      overflows = left < VIEWPORT_GUTTER;
      break;
    case "right":
      top = target.top + target.height / 2 - calloutHeight / 2;
      left = target.right + CALLOUT_OFFSET;
      overflows = left + calloutWidth > vw - VIEWPORT_GUTTER;
      break;
  }

  return { top, left, overflows };
}

function resolveCalloutLayout(
  preferred: ContextualTourPlacement,
  target: DOMRect,
  calloutWidth: number,
  calloutHeight: number,
): PositionedCallout {
  const vw = typeof window === "undefined" ? 1024 : window.innerWidth;
  const vh = typeof window === "undefined" ? 768 : window.innerHeight;

  const primary = computePositionFor(preferred, target, calloutWidth, calloutHeight);
  let chosenPlacement = preferred;
  let chosen = primary;

  if (primary.overflows) {
    const opposite = flipPlacement(preferred);
    const secondary = computePositionFor(opposite, target, calloutWidth, calloutHeight);
    if (!secondary.overflows) {
      chosenPlacement = opposite;
      chosen = secondary;
    }
  }

  const clampedTop = clamp(chosen.top, VIEWPORT_GUTTER, vh - calloutHeight - VIEWPORT_GUTTER);
  const clampedLeft = clamp(chosen.left, VIEWPORT_GUTTER, vw - calloutWidth - VIEWPORT_GUTTER);

  const hasNonZeroTarget = target.width > 0 && target.height > 0;
  const ring: RectBox | null = hasNonZeroTarget
    ? {
        top: Math.max(0, target.top - RING_PAD),
        left: Math.max(0, target.left - RING_PAD),
        width: target.width + RING_PAD * 2,
        height: target.height + RING_PAD * 2,
      }
    : null;

  return {
    top: clampedTop,
    left: clampedLeft,
    placement: chosenPlacement,
    ring,
  };
}

export function ContextualTourOverlay({
  tour,
  stepIndex,
  zh,
  onStepChange,
  onFinish,
  onDismiss,
}: {
  tour: ContextualTourDefinition;
  stepIndex: number;
  zh: boolean;
  onStepChange(nextIndex: number): void;
  onFinish(): void;
  onDismiss(): void;
}) {
  const lang = zh ? "zh" : "en";
  const t = (en: string, cn: string) => (zh ? cn : en);
  const step = tour.steps[stepIndex] ?? tour.steps[0];
  const isFinalStep = stepIndex >= tour.steps.length - 1;
  const isMultiStep = tour.steps.length > 1;
  const calloutRef = useRef<HTMLDivElement | null>(null);
  const [targetEl, setTargetEl] = useState<HTMLElement | null>(null);
  const [layout, setLayout] = useState<PositionedCallout>({
    top: VIEWPORT_GUTTER,
    left: VIEWPORT_GUTTER,
    placement: step?.placement ?? "bottom",
    ring: null,
  });

  // Resolve target element for the current step (handles brief async mount transitions).
  useEffect(() => {
    if (!step) return;
    setTargetEl(null);
    return requestContextualTourWhenReady({
      targetSelector: contextualTourSelector(step.target),
      onReady: (el) => setTargetEl(el),
    });
  }, [step?.target]);

  const recompute = useCallback(() => {
    if (!step || !targetEl || !targetEl.isConnected) return;
    const targetRect = targetEl.getBoundingClientRect();
    const calloutRect = calloutRef.current?.getBoundingClientRect();
    const width = calloutRect && calloutRect.width > 0 ? calloutRect.width : FALLBACK_WIDTH;
    const height = calloutRect && calloutRect.height > 0 ? calloutRect.height : FALLBACK_HEIGHT;
    setLayout(resolveCalloutLayout(step.placement, targetRect, width, height));
  }, [step, targetEl]);

  useLayoutEffect(() => {
    recompute();
  }, [recompute]);

  useEffect(() => {
    if (!targetEl) return;
    const onResizeOrScroll = () => recompute();
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(onResizeOrScroll);
      observer.observe(targetEl);
      if (calloutRef.current) observer.observe(calloutRef.current);
    }

    return () => {
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
      observer?.disconnect();
    };
  }, [targetEl, recompute]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onDismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onDismiss]);

  // Allow users to click the highlighted control directly to finish single/final steps without obstruction.
  useEffect(() => {
    if (!targetEl || !isFinalStep) return;
    const onDocumentClick = (event: MouseEvent) => {
      if (event.target instanceof Node && targetEl.contains(event.target)) {
        onFinish();
      }
    };
    document.addEventListener("click", onDocumentClick, true);
    return () => document.removeEventListener("click", onDocumentClick, true);
  }, [targetEl, isFinalStep, onFinish]);

  if (!step || !targetEl || typeof document === "undefined") return null;

  return createPortal(
    <>
      {layout.ring && (
        <div
          className="duya-tour-ring"
          aria-hidden="true"
          style={{
            top: `${layout.ring.top}px`,
            left: `${layout.ring.left}px`,
            width: `${layout.ring.width}px`,
            height: `${layout.ring.height}px`,
          }}
        />
      )}
      <div
        ref={calloutRef}
        className="duya-tour-callout"
        role="dialog"
        aria-modal="false"
        aria-label={step.title[lang]}
        data-contextual-tour-id={tour.id}
        data-contextual-tour-step={step.id}
        data-placement={layout.placement}
        style={{
          top: `${layout.top}px`,
          left: `${layout.left}px`,
        }}
      >
        <div className="duya-tour-header">
          <h4 className="duya-tour-title">{step.title[lang]}</h4>
          <IconButton
            icon="close"
            label={t("Close tip", "关闭提示")}
            onClick={onDismiss}
          />
        </div>
        <p className="duya-tour-body">{step.body[lang]}</p>
        <div className="duya-tour-footer">
          {isMultiStep && (
            <span className="duya-tour-progress">
              {stepIndex + 1}/{tour.steps.length}
            </span>
          )}
          <div className="duya-tour-actions">
            {stepIndex > 0 && (
              <Button tone="quiet" onClick={() => onStepChange(stepIndex - 1)}>
                {t("Back", "上一步")}
              </Button>
            )}
            {isFinalStep ? (
              <Button tone="primary" onClick={onFinish}>
                {t("Got it", "完成")}
              </Button>
            ) : (
              <Button tone="primary" onClick={() => onStepChange(stepIndex + 1)}>
                {t("Next", "下一步")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
}
