import React, { useMemo, useState } from "react";
import { isSessionRunning } from "@duya/client";
import type { UiShellRenderProps } from "../../types";
import { UiSessionTimeline } from "../../../runtime/activation";

/** The default central view is replaceable independently of the shell layout. */
export function SessionStage({ projection, registry, markdown, theme, rawMode, onSend, onSteer, onCancel, onRespondInteraction }: UiShellRenderProps) {
  const [draft, setDraft] = useState("");
  const running = projection ? isSessionRunning(projection) : false;
  const activated = useMemo(() => ({
    plan: { target: "desktop" as const }, registry, shell: null, markdown,
    getThemeCssVariables: (mode: "light" | "dark") => registry.getThemeCssVariables(mode),
  }), [registry, markdown]);
  return <>
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      {projection ? <UiSessionTimeline projection={projection} activated={activated} theme={theme} rawMode={rawMode} respondInteraction={onRespondInteraction} /> : <div className="flex h-full items-center justify-center text-xs text-[var(--muted)]">No active session</div>}
    </div>
    {onSend && <form className="flex items-center gap-2 border-t border-[var(--border-weak)] p-3" onSubmit={(event) => {
      event.preventDefault();
      const text = draft.trim();
      if (!text) return;
      setDraft("");
      if (running && onSteer) void onSteer(text); else void onSend(text);
    }}>
      <input type="text" value={draft} onChange={(event) => setDraft(event.target.value)} aria-label="Message input" placeholder={running ? "Steer active turn…" : "Send a message…"} className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--composer-bg)] px-3 py-2 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]" />
      {running && onCancel && <button type="button" onClick={() => void onCancel()} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--muted)] hover:text-[var(--text)]">Stop</button>}
      <button type="submit" disabled={!draft.trim()} className="rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white disabled:opacity-50">{running ? "Steer" : "Send"}</button>
    </form>}
  </>;
}
