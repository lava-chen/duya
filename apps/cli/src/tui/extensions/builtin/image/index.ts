import { ImagePreview } from "./preview.js";
import { ImageResources } from "./resource.js";
import type { TuiExtension } from "../../types.js";

export const BUILTIN_IMAGE_RENDERER_ID = "builtin.image-terminal";

/**
 * Built-in terminal image overlay extension supporting Kitty and iTerm2 graphics protocols.
 */
export function createImageTuiExtension(): TuiExtension {
  let resources: ImageResources | undefined;

  return {
    name: "builtin.image",
    order: 5,
    register(api) {
      api.registerImageRenderer?.({
        id: BUILTIN_IMAGE_RENDERER_ID,
        priority: 0,
        isSupported: (caps) => Boolean(caps.images),
        createOverlay(target, caps, onUpdate) {
          resources ??= new ImageResources();
          const next = new ImagePreview(target, caps);
          let closed = false;
          void resources.load(target, next.abort.signal).then(
            (resource) => {
              if (!closed) {
                next.resource = resource;
                onUpdate();
              }
            },
            (error: unknown) => {
              if (!closed) {
                next.error = error instanceof Error ? error.message : String(error);
                onUpdate();
              }
            },
          );
          return {
            target,
            render: (width, height, theme, color) => next.render(width, height, theme, color),
            close: () => {
              closed = true;
              return next.close();
            },
          };
        },
        dispose() {
          resources?.clear();
          resources = undefined;
        },
      });
    },
  };
}
