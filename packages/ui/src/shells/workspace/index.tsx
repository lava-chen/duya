import React from "react";
import type { UiExtension } from "../../extensions/types";
import { WorkbenchShell } from "../../shell-engine/WorkbenchShell";

export const WORKSPACE_SHELL_ID = "builtin.workspace";

/**
 * Default desktop/web workbench shell registered as a replaceable `UiShellRegistration`.
 */
export function createWorkspaceShellExtension(): UiExtension {
  return {
    name: "builtin.shell.workspace",
    order: 15,
    register(api) {
      api.registerShell?.({
        id: WORKSPACE_SHELL_ID,
        name: "Workspace",
        priority: 0,
        render: (props) => <WorkbenchShell {...props} />,
      });
    },
  };
}
