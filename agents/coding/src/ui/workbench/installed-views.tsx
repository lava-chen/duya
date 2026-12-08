import React from "react";
import type { HostWorkbenchView } from "@duya/ui";
import type { UiExtension } from "../extensions/types";

const drawer = "workbench.panel/v1";
const sidebar = "workbench.sidebar/v1";
export const codingWorkbenchPoints = [drawer, sidebar] as const;

export function workbenchViewExtension(views: readonly HostWorkbenchView[] = []): UiExtension {
  return {
    name: "coding.installed-views",
    register(api) {
      for (const view of views) {
        if (view.point === drawer) {
          api.registerPanelPage?.({
            id: view.id, title: view.title,
            render: (_tab, ctx) => <div style={{ minHeight: 180, height: "100%" }}>{view.render(ctx.activeActorId)}</div>,
          });
          api.registerRailAction?.({ id: view.id, label: view.title, pageId: view.id, order: 180 });
        } else if (view.point === sidebar) {
          api.registerSidebarSection?.({
            id: view.id, order: 180,
            render: ctx => <div style={{ height: 52 }}>{view.render(ctx.activeActorId)}</div>,
          });
        }
      }
    },
  };
}
