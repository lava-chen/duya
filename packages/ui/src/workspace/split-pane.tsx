import React, { useId, useRef, type ReactNode } from "react";

export function SplitPane({ primary, secondary, value, onChange, label, min = 25, max = 75 }: {
  primary: ReactNode; secondary?: ReactNode; value: number; onChange(value: number): void;
  label: string; min?: number; max?: number;
}) {
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  const percent = Math.min(max, Math.max(min, Number.isFinite(value) ? value : 50));
  const set = (next: number) => onChange(Math.min(max, Math.max(min, Math.round(next))));
  return <div ref={root} className="duya-split-pane"
    style={secondary == null ? undefined : { gridTemplateColumns: `minmax(0,${percent}fr) auto minmax(0,${100-percent}fr)` }}>
    <div id={id} className="duya-split-content">{primary}</div>
    {secondary != null && <>
      <div role="separator" tabIndex={0} aria-label={label} aria-controls={id} aria-orientation="vertical"
        aria-valuemin={min} aria-valuemax={max} aria-valuenow={percent}
        className="duya-split-handle" onPointerDown={event => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          event.currentTarget.focus();
        }} onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const rect = root.current?.getBoundingClientRect();
          if (!rect?.width) return;
          const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
          set(((rtl ? rect.right - event.clientX : event.clientX - rect.left) / rect.width) * 100);
        }} onKeyDown={event => {
          const arrow = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
          const rtl = arrow && getComputedStyle(event.currentTarget).direction === "rtl";
          const next = event.key === "Home" ? min : event.key === "End" ? max : arrow ? percent + arrow * (rtl ? -5 : 5) : null;
          if (next !== null) { event.preventDefault(); set(next); }
        }} />
      <div className="duya-split-content">{secondary}</div>
    </>}
  </div>;
}
