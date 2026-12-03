import React, { type ComponentPropsWithoutRef } from "react";

const classes = (base: string, name?: string) => name ? `${base} ${name}` : base;

export function Switch({ className, ...props }: Omit<ComponentPropsWithoutRef<"input">, "role" | "type">) {
  return <input {...props} role="switch" type="checkbox" className={classes("duya-settings-switch", className)} />;
}
