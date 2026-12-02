import * as React from "react";
import { cn } from "@/lib/utils";

export interface SettingsPageHeaderProps {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}

/** Top-of-page title block matching the clean P3–P5 settings header hierarchy. */
export function SettingsPageHeader({
  title,
  description,
  action,
  className,
}: SettingsPageHeaderProps) {
  return (
    <div className={cn("flex items-start justify-between gap-4 mb-6", className)}>
      <div className="min-w-0">
        <h1 className="text-[20px] font-semibold tracking-tight text-foreground leading-tight">
          {title}
        </h1>
        {description && (
          <p className="text-[13px] text-muted-foreground mt-1 leading-snug">
            {description}
          </p>
        )}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export interface SettingsSectionProps {
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  variant?: "default" | "danger";
  action?: React.ReactNode;
  icon?: React.ReactNode;
}

export function SettingsSection({
  title,
  description,
  children,
  className,
  variant = "default",
  action,
  icon,
}: SettingsSectionProps) {
  return (
    <section className={cn("mb-6", className)}>
      <div className="flex items-end justify-between gap-4 mb-2 px-0.5">
        <div className="flex items-center gap-2 min-w-0">
          {icon && (
            <div className="w-5 h-5 rounded-md bg-muted/60 flex items-center justify-center text-muted-foreground shrink-0">
              {icon}
            </div>
          )}
          <div className="min-w-0">
            <h3
              className={cn(
                "text-[12px] font-medium tracking-normal text-muted-foreground",
                variant === "danger" && "text-destructive"
              )}
            >
              {title}
            </h3>
            {description && (
              <p className="text-[12px] text-muted-foreground/80 mt-0.5 leading-snug">
                {description}
              </p>
            )}
          </div>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {children}
    </section>
  );
}
