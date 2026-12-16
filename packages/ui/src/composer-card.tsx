import React, { type ComponentPropsWithoutRef } from "react";

export function ComposerCardStack({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return <div {...props} className={["duya-composer-card-stack", className].filter(Boolean).join(" ")} />;
}

export function ComposerCard({ className, ...props }: ComponentPropsWithoutRef<"section">) {
  return <section {...props} className={["duya-composer-request-card", className].filter(Boolean).join(" ")} />;
}

/** Visual slots only. The calling surface owns selection, validation and submission. */
export function ComposerCardChoice({ index, shortcut, className, children, ...props }: ComponentPropsWithoutRef<"button"> & {
  index: React.ReactNode;
  shortcut?: React.ReactNode;
}) {
  return <button type="button" {...props} className={["duya-composer-card-choice", className].filter(Boolean).join(" ")}>
    <span className="duya-composer-card-marker" aria-hidden="true">{index}</span>
    <span className="duya-composer-card-choice-label">{children}</span>
    {shortcut && <span className="duya-composer-card-choice-hint" aria-hidden="true">{shortcut}</span>}
  </button>;
}
