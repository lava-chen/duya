import React, { type ComponentPropsWithoutRef, type ReactNode } from "react";
export function WorkbenchSurface({ theme, product, children, ...props }: ComponentPropsWithoutRef<"section"> & {
  theme?: "light" | "dark"; product?: "web";
}) {
  return <section {...props} data-duya-workbench="" data-theme={theme} data-duya-product={product}>{children}</section>;
}
export function Panel({ title, icon, actions, children, tab, id, tabPanel }: {
  title: string; icon?: ReactNode; actions?: ReactNode; children: ReactNode; tab?: string; id?: string; tabPanel?: boolean;
}) {
  return <section className="duya-workspace-panel" role={tabPanel ? "tabpanel" : undefined} aria-label={title} data-duya-panel-tab={tab} id={id}>
    <header><h2>{icon}{title}</h2>{actions}</header>
    <div className="duya-workspace-panel-content">{children}</div>
  </section>;
}
export function EmptyState({ children, ...props }: ComponentPropsWithoutRef<"p">) {
  return <p role="status" {...props}>{children}</p>;
}

export { SplitPane } from "./split-pane";
export { TreeView, type TreeItem } from "./tree-view";
export { TabBar } from "./tab-bar";

export { PaneResizeHandle } from "./pane-resize-handle";
export {
  listWorkbenchRailActions, listWorkbenchViews, resolveWorkbenchView,
  type WorkbenchRailContribution, type WorkbenchViewContribution, type WorkbenchViewTab,
} from "./contributions";
