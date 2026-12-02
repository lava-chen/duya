import * as React from "react";
import { cn } from "@/lib/utils";

export interface SettingsToggleProps {
  label: React.ReactNode;
  description?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}

export function SettingsToggle({
  label,
  description,
  checked,
  onCheckedChange,
  disabled,
  className,
}: SettingsToggleProps) {
  const id = React.useId();

  return (
    <div
      className={cn(
        "flex items-center justify-between py-3",
        disabled && "opacity-50",
        className
      )}
    >
      <label htmlFor={id} className="flex-1 min-w-0 cursor-pointer select-none pr-4">
        <div className="text-[13px] font-medium text-foreground leading-snug">{label}</div>
        {description && (
          <div className="text-[12px] text-muted-foreground leading-snug mt-0.5">{description}</div>
        )}
      </label>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        id={id}
        disabled={disabled}
        onClick={() => onCheckedChange(!checked)}
        className={cn(
          "relative w-9 h-5 rounded-full transition-colors duration-150 shrink-0",
          checked
            ? "bg-accent"
            : "bg-[rgba(0,0,0,0.16)] dark:bg-[rgba(255,255,255,0.16)]",
          disabled && "cursor-not-allowed"
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform duration-150",
            checked ? "translate-x-4" : "translate-x-0"
          )}
        />
      </button>
    </div>
  );
}
