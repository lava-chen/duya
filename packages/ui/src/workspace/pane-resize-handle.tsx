import React, { useRef, type RefObject } from "react";

export function PaneResizeHandle({ label, side, bounds, className, controls, onResize }: {
  label: string;
  side: "start" | "end";
  bounds: RefObject<HTMLElement | null>;
  className?: string;
  controls?: string;
  onResize(pixels: number | undefined): void;
}) {
  const grip = useRef(0);
  const widthAt = (node: HTMLElement, x: number) => {
    const rect = bounds.current?.getBoundingClientRect();
    if (!rect) return;
    const fromRight = (side === "end") !== (getComputedStyle(node).direction === "rtl");
    return fromRight ? rect.right - x : x - rect.left;
  };
  return <div role="separator" tabIndex={0} aria-orientation="vertical" aria-label={label} aria-controls={controls}
    className={`duya-split-handle ${className ?? ""}`}
    onPointerDown={event => {
      if (event.button !== 0 || event.isPrimary === false) return;
      const handle = event.currentTarget.getBoundingClientRect();
      grip.current = event.clientX - (handle.left + handle.width / 2);
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.focus();
    }}
    onPointerMove={event => {
      if (event.isPrimary === false || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const width = widthAt(event.currentTarget, event.clientX - grip.current);
      if (width !== undefined) onResize(width);
    }}
    onKeyDown={event => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const step = event.key === "ArrowLeft" ? -32 : event.key === "ArrowRight" ? 32 : 0;
      if (!step && event.key !== "Home") return;
      event.preventDefault();
      if (!step) { onResize(undefined); return; }
      const handle = event.currentTarget.getBoundingClientRect();
      const width = widthAt(event.currentTarget, handle.left + handle.width / 2 + step);
      if (width !== undefined) onResize(width);
    }} />;
}
