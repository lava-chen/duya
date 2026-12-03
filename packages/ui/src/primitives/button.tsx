import React, { type ComponentPropsWithoutRef } from "react";

const classes = (base: string, name?: string) => name ? `${base} ${name}` : base;

export function Button({ type = "button", className, ...props }: ComponentPropsWithoutRef<"button">) {
  return <button type={type} className={classes("duya-button", className)} {...props} />;
}
