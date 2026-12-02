import * as React from "react";
import { cn } from "@/lib/utils";
import { EyeIcon, EyeSlashIcon } from "@/components/icons";
import { IconButton } from "@/components/ui/IconButton";

export interface SettingsInputProps {
  label?: string;
  description?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: "text" | "password" | "email" | "url" | "number";
  disabled?: boolean;
  error?: string;
  action?: React.ReactNode;
  className?: string;
  onBlur?: () => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
}

export function SettingsInput({
  label,
  description,
  value,
  onChange,
  placeholder,
  type = "text",
  disabled,
  error,
  action,
  className,
  onBlur,
  onKeyDown,
}: SettingsInputProps) {
  const id = React.useId();
  const [showPassword, setShowPassword] = React.useState(false);
  const isPassword = type === "password";
  const inputType = isPassword && showPassword ? "text" : type;

  return (
    <div className={cn("py-3 space-y-1.5", className)}>
      {label && (
        <div>
          <label htmlFor={id} className="text-[13px] font-medium text-foreground block leading-snug">
            {label}
          </label>
          {description && (
            <span className="text-[12px] text-muted-foreground leading-snug">{description}</span>
          )}
        </div>
      )}
      <div className="flex gap-2">
        <div className={cn("relative flex-1", error && "ring-1 ring-destructive rounded-lg")}>
          <input
            id={id}
            type={inputType}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            disabled={disabled}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
            className={cn(
              "w-full h-8 px-2.5 rounded-md border text-[13px] bg-[var(--background)]/50 text-foreground",
              "focus:outline-none focus:ring-1 focus:ring-accent/40 focus:border-accent/60",
              "placeholder:text-muted-foreground/60",
              "disabled:opacity-50 disabled:cursor-not-allowed",
              "border-border/60",
              isPassword && "pr-9"
            )}
          />
          {isPassword && (
            <IconButton
              variant="ghost"
              size="sm"
              aria-label={showPassword ? "Hide password" : "Show password"}
              onClick={() => setShowPassword(!showPassword)}
              className="absolute right-1.5 top-1/2 -translate-y-1/2"
              tabIndex={-1}
            >
              {showPassword ? <EyeSlashIcon size={15} /> : <EyeIcon size={15} />}
            </IconButton>
          )}
        </div>
        {action}
      </div>
      {error && <p className="text-[12px] text-destructive">{error}</p>}
    </div>
  );
}

export function SettingsInputRow({
  label,
  description,
  value,
  onChange,
  placeholder,
  type = "text",
  disabled,
  error,
  className,
  onBlur,
}: SettingsInputProps) {
  const id = React.useId();

  return (
    <div
      className={cn(
        "flex items-center justify-between py-3",
        disabled && "opacity-50",
        className
      )}
    >
      <div className="flex-1 min-w-0 pr-4">
        <label htmlFor={id} className="text-[13px] font-medium text-foreground block leading-snug">
          {label}
        </label>
        {description && (
          <p className="text-[12px] text-muted-foreground leading-snug mt-0.5">{description}</p>
        )}
        {error && <p className="text-[12px] text-destructive mt-1">{error}</p>}
      </div>
      <div className={cn("shrink-0", error && "ring-1 ring-destructive rounded-lg")}>
        <input
          id={id}
          type={type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          disabled={disabled}
          onBlur={onBlur}
          className={cn(
            "w-[200px] h-8 px-2.5 rounded-md border text-[13px] bg-[var(--background)]/50 text-foreground",
            "focus:outline-none focus:ring-1 focus:ring-accent/40 focus:border-accent/60",
            "placeholder:text-muted-foreground/60",
            "disabled:opacity-50 disabled:cursor-not-allowed",
            "border-border/60"
          )}
        />
      </div>
    </div>
  );
}
