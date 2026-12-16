import { UiExtensionRegistry } from "../workbench/runtime/registry";
import { createWorkspaceShellExtension } from "./workspace-shell";
import type { UiExtension } from "../extensions/types";
import { createArtifactsUiExtension } from "./artifacts/index";
import { createFilesUiExtension, type UiFilesPort } from "./files/index";
import { createCodeReviewUiExtension, type UiReviewPort } from "./code-review/index";
import { createConversationUiExtension } from "./conversation/index";
import { createInteractionUiExtension } from "./interaction/index";
import { createMarkdownUiExtension } from "./markdown/index";
import { createInboxUiExtension } from "./inbox/index";
import { createSessionInspectorUiExtension } from "./session-inspector/index";
import { createTerminalUiExtension, type UiTerminalPort } from "./terminal/index";
import { createWorkbenchUiExtension } from "./workbench/index";

export { createArtifactsUiExtension } from "./artifacts/index";
export { createFilesUiExtension } from "./files/index";
export type { UiFilesPort, UiFileEntry } from "./files/index";
export { createCodeReviewUiExtension } from "./code-review/index";
export type { UiReviewPort, UiReviewFile } from "./code-review/index";
export { createConversationUiExtension } from "./conversation/index";
export { createInteractionUiExtension } from "./interaction/index";
export { createMarkdownUiExtension } from "./markdown/index";
export { createSessionInspectorUiExtension } from "./session-inspector/index";
export { createTerminalUiExtension } from "./terminal/index";
export type { UiTerminalPort, UiTerminalHandle } from "./terminal/index";
export { createWorkbenchUiExtension } from "./workbench/index";
export { createWorkspaceShellExtension } from "./workspace-shell";

export interface BuiltinUiPorts {
  readonly files?: UiFilesPort;
  readonly review?: UiReviewPort;
  readonly terminal?: UiTerminalPort;
}

export function createBuiltinUiExtensions(ports: BuiltinUiPorts = {}): UiExtension[] {
  return [
    createMarkdownUiExtension(),
    createConversationUiExtension(),
    createArtifactsUiExtension(),
    createInteractionUiExtension(),
    createWorkbenchUiExtension(),
    createSessionInspectorUiExtension(),
    createInboxUiExtension(),
    createFilesUiExtension(ports.files),
    createCodeReviewUiExtension(ports.review),
    createTerminalUiExtension(ports.terminal),
    createWorkspaceShellExtension(),
  ];
}

export function createBuiltinUiRegistry(
  extraExtensions: ReadonlyArray<UiExtension> = [],
): UiExtensionRegistry {
  const registry = new UiExtensionRegistry();
  registry.registerExtensions([...createBuiltinUiExtensions(), ...extraExtensions]);
  return registry;
}

export { CodingPermissionHostContext, CodingPermissionApprovalCard } from "./workbench/index";
