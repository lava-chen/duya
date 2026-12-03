import React, { type ComponentPropsWithoutRef } from "react";
export function CodeBlock({ children, ...props }: ComponentPropsWithoutRef<"pre">) {
  return <pre className="duya-agent-code" {...props}><code>{children}</code></pre>;
}

export { MarkdownView, type MarkdownViewProps } from "./markdown";
