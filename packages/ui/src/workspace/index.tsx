import React, { type ComponentPropsWithoutRef, type ReactNode } from "react";
export function WorkbenchSurface({ theme, product, children, ...props }: ComponentPropsWithoutRef<"section"> & {
  theme?: "light" | "dark"; product?: "web";
}) {
  return <section {...props} data-duya-workbench="" data-theme={theme} data-duya-product={product}>{children}</section>;
}
export function Panel({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return <section className="duya-workspace-panel" aria-label={title}>
    <header><h2>{title}</h2>{actions}</header>
    {children}
  </section>;
}
export function EmptyState({ children, ...props }: ComponentPropsWithoutRef<"p">) {
  return <p role="status" {...props}>{children}</p>;
}
