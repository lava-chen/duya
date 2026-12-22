import React from "react";
import { Tooltip } from "@duya/ui/primitives";

const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function SetupGuideProgressRing({
  done,
  total,
  label,
}: {
  done: number;
  total: number;
  label: string;
}) {
  const safeTotal = Math.max(total, 1);
  const safeDone = Math.min(Math.max(done, 0), safeTotal);
  const offset = CIRCUMFERENCE * (1 - safeDone / safeTotal);

  return (
    <Tooltip text={`${safeDone}/${safeTotal}`}>
      {(describedBy) => (
        <span className="duya-setup-ring" aria-label={label} aria-describedby={describedBy}>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <circle
              className="duya-setup-ring-track"
              cx="10"
              cy="10"
              r={RADIUS}
              fill="none"
              strokeWidth="2.2"
            />
            <circle
              className="duya-setup-ring-fill"
              cx="10"
              cy="10"
              r={RADIUS}
              fill="none"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray={CIRCUMFERENCE}
              strokeDashoffset={offset}
            />
          </svg>
        </span>
      )}
    </Tooltip>
  );
}
