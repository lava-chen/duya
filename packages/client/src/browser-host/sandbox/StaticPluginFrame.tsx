import React from "react";
import { sandboxedViewProps } from "../views";

/** Opaque hosted document: no same origin, host bridge, or network access. */
export function StaticPluginFrame({ title, html }: { title: string; html: string }) {
  return <iframe {...sandboxedViewProps(title, html)} />;
}
