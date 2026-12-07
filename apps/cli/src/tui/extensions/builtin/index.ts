import {
  createArtifactsTuiExtension, createConversationTuiExtension, createInteractionTuiExtension,
} from "./traits/index.js";
import { TuiExtensionRegistry } from "../../runtime/registry.js";
import { createSessionShellExtension } from "../../shells/session/index.js";
import type { TuiExtension } from "../types.js";
import { createConversationProtocolTuiExtension } from "./conversation/index.js";
import { createFallbackProtocolTuiExtension } from "./fallback/index.js";
import { createImageTuiExtension } from "./image/index.js";
import { createLinksTuiExtension } from "./links/index.js";
import { createMarkdownTuiExtension } from "./markdown/index.js";

export { createConversationProtocolExtension, createConversationProtocolTuiExtension } from "./conversation/index.js";
export { createFallbackProtocolExtension, createFallbackProtocolTuiExtension } from "./fallback/index.js";
export { createImageTuiExtension } from "./image/index.js";
export { createLinksTuiExtension } from "./links/index.js";
export { createMarkdownTuiExtension } from "./markdown/index.js";
export { createSessionShellExtension } from "../../shells/session/index.js";

export function createBuiltinTuiExtensions(getRegistry?: () => TuiExtensionRegistry): TuiExtension[] {
  return [
    createMarkdownTuiExtension(),
    createImageTuiExtension(),
    createLinksTuiExtension(),
    createConversationTuiExtension(),
    createArtifactsTuiExtension(),
    createInteractionTuiExtension(),
    createConversationProtocolTuiExtension(getRegistry),
    createFallbackProtocolTuiExtension(),
    createSessionShellExtension(),
  ];
}

export function createBuiltinTuiRegistry(
  extraExtensions: ReadonlyArray<TuiExtension> = [],
): TuiExtensionRegistry {
  const registry = new TuiExtensionRegistry();
  registry.registerExtensions([...createBuiltinTuiExtensions(() => registry), ...extraExtensions]);
  return registry;
}
