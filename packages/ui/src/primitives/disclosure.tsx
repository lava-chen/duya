import React, { type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Icon } from "./icon";

type Props = ComponentPropsWithoutRef<"details"> & { label: ReactNode; meta?: ReactNode };

export function Disclosure({ label, meta, children, className, ...props }: Props) {
  return <details {...props} className={["duya-disclosure", className].filter(Boolean).join(" ")}>
    <summary>
      <span className="duya-disclosure-label">{label}</span>
      {meta !== undefined && <span className="duya-disclosure-meta">{meta}</span>}
      <Icon name="chevron" size="sm" />
    </summary>
    <div className="duya-disclosure-body">{children}</div>
  </details>;
}
