import { openTarget } from "./open.js";
import type { TuiExtension } from "../../types.js";

/**
 * Built-in link handling chain: opens image targets in the terminal overlay when
 * an image renderer supports the current terminal, otherwise delegates externally.
 */
export function createLinksTuiExtension(): TuiExtension {
  return {
    name: "builtin.links",
    order: 5,
    register(api) {
      api.registerLinkHandler?.({
        id: "builtin.links.image-overlay",
        priority: 10,
        match: (_target, linkId) => linkId === "image",
        handle: (target, ctx) => ctx.showImageOverlay(target),
      });

      api.registerLinkHandler?.({
        id: "builtin.links.open-external",
        priority: 0,
        match: () => true,
        handle: async (target) => {
          await openTarget(target);
          return true;
        },
      });
    },
  };
}
