import * as React from "react";
import { cn } from "@/lib/utils";

export interface SettingsCardProps {
  children: React.ReactNode;
  className?: string;
  divided?: boolean;
  variant?: "default" | "highlight" | "danger" | "success";
}

export function SettingsCard({
  children,
  className,
  divided = true,
  variant = "default",
}: SettingsCardProps) {
  const childArray = React.Children.toArray(children).filter(Boolean);

  const variantStyles = {
    default: "bg-[var(--surface)] border-border/60",
    highlight: "bg-accent/[0.05] border-accent/25",
    danger: "bg-destructive/[0.05] border-destructive/25",
    success: "bg-green-500/[0.05] border-green-500/25",
  };

  return (
    <div
      className={cn(
        "rounded-xl border px-4 transition-colors duration-150",
        variantStyles[variant],
        className
      )}
    >
      {divided && childArray.length > 1
        ? childArray.map((child, index) => (
            <React.Fragment key={index}>
              {index > 0 && <div className="h-px bg-border/40 -mx-4" />}
              {child}
            </React.Fragment>
          ))
        : children}
    </div>
  );
}

export function SettingsCardFooter({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "-mx-4 px-4 py-2.5 border-t border-border/40 bg-muted/20 flex items-center justify-end gap-2",
        className
      )}
    >
      {children}
    </div>
  );
}
