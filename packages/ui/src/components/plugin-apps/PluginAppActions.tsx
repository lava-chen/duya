"use client";

import { PluginAppLauncher } from "./PluginAppLauncher";
import { useTranslation } from "@/hooks/useTranslation";
import { useConversationStore } from "@/stores/conversation-store";
import { useOptionalPanel } from "@/hooks/usePanel";
import { Button } from "@/components/ui/Button";
import { getPluginUiSurfaceIcon } from "./plugin-ui-surface-icons";
import type { MiniAppSurfaces } from "./useMiniAppCatalog";
import type { PluginRegistryEntry } from "@/lib/plugin-types";
import { capturePluginAppBinding, openPluginApp } from "./open-plugin-app";

/** Launch the app entry points owned by an installed plugin. */
export function PluginAppActions({ plugin, surfaces }: { plugin: PluginRegistryEntry; surfaces: MiniAppSurfaces }) {
  const { locale } = useTranslation();
  const panel = useOptionalPanel();
  const activeThreadId = useConversationStore((state) => state.activeThreadId);
  const available = surfaces.filter((surface) =>
    surface.pluginId === plugin.id && (surface.availability !== "session" || Boolean(activeThreadId)));
  if (!plugin.enabled || (!plugin.apps?.length && !available.length)) return null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <PluginAppLauncher pluginId={plugin.id} apps={plugin.apps ?? []} />
      {available.map((surface) => {
        const Icon = getPluginUiSurfaceIcon(surface.icon);
        const title = surface.title[locale] ?? surface.title.en;
        return (
          <Button
            key={surface.id}
            variant="secondary"
            size="sm"
            onClick={() => openPluginApp(panel, {
              pluginId: surface.pluginId,
              appId: surface.appId,
              surfaceId: surface.id,
              server: surface.server,
              title,
              icon: surface.icon,
              availability: surface.availability,
              binding: capturePluginAppBinding(activeThreadId),
            })}
          >
            <Icon size={14} stroke={1.5} />
            {title}
          </Button>
        );
      })}
    </div>
  );
}
