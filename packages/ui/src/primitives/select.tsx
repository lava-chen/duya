import React, { type ComponentPropsWithoutRef } from "react";

const classes = (base: string, name?: string) => name ? `${base} ${name}` : base;

export function Select({ className, ...props }: ComponentPropsWithoutRef<"select">) {
  return <select className={classes("duya-select", className)} {...props} />;
}
