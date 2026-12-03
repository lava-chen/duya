import { TuiExtensionRegistry } from "../../runtime/registry.js";
import { createSessionShellExtension } from "../../shells/session/index.js";
import type { TuiExtension } from "../types.js";
import { createArtifactsTuiExtension } from "./artifacts/index.js";
import { createConversationTuiExtension } from "./conversation/index.js";
import { createImageTuiExtension } from "./image/index.js";
import { createInteractionTuiExtension } from "./interaction/index.js";
import { createLinksTuiExtension } from "./links/index.js";
import { createMarkdownTuiExtension } from "./markdown/index.js";

export { createArtifactsTuiExtension } from "./artifacts/index.js";
export { createConversationTuiExtension } from "./conversation/index.js";
export { createImageTuiExtension } from "./image/index.js";
export { createInteractionTuiExtension } from "./interaction/index.js";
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
