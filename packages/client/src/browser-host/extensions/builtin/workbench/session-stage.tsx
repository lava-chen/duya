import React, { useMemo, useState } from "react";
import { Composer } from "@duya/ui/agent";
import { EmptyState } from "@duya/ui/workspace";
import type { UiShellRenderProps } from "../../types";
import { UiSessionTimeline } from "../../../runtime/activation";

/** The default central view is replaceable independently of the shell layout. */
export function SessionStage({ projection, registry, markdown, theme, rawMode, onSend, onSteer, onCancel, onRespondInteraction }: UiShellRenderProps) {
  const [draft, setDraft] = useState("");
  const running = Boolean(projection && (projection.running || Object.keys(projection.ephemeralByCallId).length));
  const activated = useMemo(() => ({
    plan: { target: "desktop" as const }, registry, shell: null, markdown,
    getThemeCssVariables: (mode: "light" | "dark") => registry.getThemeCssVariables(mode),
  }), [registry, markdown]);
  return <>
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      {projection ? <UiSessionTimeline projection={projection} activated={activated} theme={theme} rawMode={rawMode} respondInteraction={onRespondInteraction} /> : <EmptyState className="flex h-full items-center justify-center">No active session</EmptyState>}
    </div>
    {onSend && <Composer value={draft} onChange={setDraft} label="Message input"
      placeholder={running ? "Steer active turn…" : "Send a message…"}
      submitLabel={running && onSteer ? "Steer" : "Send"} stopLabel="Stop"
      onStop={running && onCancel ? () => void onCancel() : undefined}
      onSubmit={text => {
        setDraft("");
        if (running && onSteer) void onSteer(text); else void onSend(text);
      }} />}
  </>;
}
