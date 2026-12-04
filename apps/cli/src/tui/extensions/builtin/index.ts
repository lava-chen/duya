import {
  createArtifactsTuiExtension, createConversationTuiExtension, createInteractionTuiExtension,
} from "@duya/agent-coding/tui-extension";
import { TuiExtensionRegistry } from "../../runtime/registry.js";
import { createSessionShellExtension } from "../../shells/session/index.js";
import type { TuiExtension } from "../types.js";
import { createImageTuiExtension } from "./image/index.js";
import { createLinksTuiExtension } from "./links/index.js";
import { createMarkdownTuiExtension } from "./markdown/index.js";

export { createImageTuiExtension } from "./image/index.js";
export { createLinksTuiExtension } from "./links/index.js";
export { createMarkdownTuiExtension } from "./markdown/index.js";
export { createSessionShellExtension } from "../../shells/session/index.js";

export function createBuiltinTuiExtensions(): TuiExtension[] {
  return [
    createMarkdownTuiExtension(),
    createImageTuiExtension(),
    createLinksTuiExtension(),
    createConversationTuiExtension(),
    createArtifactsTuiExtension(),
    createInteractionTuiExtension(),
    createSessionShellExtension(),
  ];
}

export function createBuiltinTuiRegistry(
  extraExtensions: ReadonlyArray<TuiExtension> = [],
): TuiExtensionRegistry {
  const registry = new TuiExtensionRegistry();
  registry.registerExtensions([...createBuiltinTuiExtensions(), ...extraExtensions]);
  return registry;
}
