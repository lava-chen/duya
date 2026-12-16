import React, { type ComponentPropsWithoutRef } from "react";

const classes = (base: string, name?: string) => name ? `${base} ${name}` : base;

type ButtonProps = ComponentPropsWithoutRef<"button"> & {
  tone?: "neutral" | "quiet" | "primary";
  shape?: "default" | "pill";
};

export function Button({ type = "button", tone = "neutral", shape = "default", className, ...props }: ButtonProps) {
  return (
    <button
      type={type}
      className={classes("duya-button", className)}
      data-tone={tone}
      data-shape={shape === "pill" ? "pill" : undefined}
      {...props}
    />
  );
}
