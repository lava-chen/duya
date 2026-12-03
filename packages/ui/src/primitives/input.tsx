import React, { type ComponentPropsWithoutRef } from "react";

const classes = (base: string, name?: string) => name ? `${base} ${name}` : base;

export function Input({ className, ...props }: ComponentPropsWithoutRef<"input">) {
  return <input className={classes("duya-input", className)} {...props} />;
}
