import React from "react";
import type { UiExtension } from "../../types";
import { SessionStage } from "./session-stage";

/**
 * Built-in workbench contributions (sessions sidebar section, inspector panel,
 * and workspace commands) wired via extension slots rather than hardcoded shell UI.
 */
export function createWorkbenchUiExtension(): UiExtension {
  return {
    name: "builtin.ui.workbench",
    order: 15,
    register(api) {
      api.registerWorkbenchStage?.({ id: "builtin.session-stage", render: (props) => <SessionStage {...props} /> });
      api.registerSidebarSection?.({
        id: "builtin.sessions",
        title: "Sessions",
        order: 10,
        render: (ctx) => (
          <div className="space-y-1.5 text-xs">
            {ctx.createSession ? (
              <button
                type="button"
                onClick={() => void ctx.createSession?.()}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--panel-surface)] px-2.5 py-1.5 text-left font-medium text-[var(--text)] hover:border-[var(--accent)]"
              >
                + New Session
              </button>
            ) : null}
            {ctx.sessions.length === 0 ? (
              <div className="px-1 text-[11px] text-[var(--muted)]">No sessions</div>
            ) : (
              ctx.sessions.map((session) => {
                const active = session.actorId === ctx.activeActorId;
                return (
                  <button
                    key={session.actorId}
                    type="button"
                    onClick={() => void ctx.selectSession?.(session.actorId)}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--text)]"
                        : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                    }`}
                  >
                    <span className="truncate font-medium">
                      {session.title || session.actorId.slice(0, 12)}
                    </span>
                    <span className="ml-2 shrink-0 font-mono text-[10px]">
                      {session.protocol ?? "raw"}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        ),
      });

      api.registerPanelPage?.({
        id: "builtin.inspector",
        title: "Inspector",
        multiInstance: false,
        render: (_tab, ctx) => {
          const snap = ctx.activeProjection;
          if (!snap) {
            return <div className="text-xs text-[var(--muted)]">No active session</div>;
          }
          return (
            <div data-duya-inspector={snap.actorId} className="space-y-2 text-xs">
              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2.5">
                <div>
                  <span className="text-[var(--muted)]">Actor:</span>{" "}
                  <span className="font-mono text-[var(--text)]">{snap.actorId}</span>
                </div>
                <div>
                  <span className="text-[var(--muted)]">Protocol:</span>{" "}
                  <span className="font-mono text-[var(--accent)]">
                    {snap.protocol ?? "raw"}
                  </span>
                </div>
                <div>
                  <span className="text-[var(--muted)]">Traits:</span>{" "}
                  <span className="font-mono text-[var(--text)]">
                    {snap.traits.join(", ") || "(none)"}
                  </span>
                </div>
                <div>
                  <span className="text-[var(--muted)]">Entries:</span>{" "}
                  <span className="font-mono text-[var(--text)]">{snap.entries.length}</span>
                </div>
              </div>
            </div>
          );
        },
      });

      api.registerRailAction?.({
        id: "builtin.rail.inspector",
        label: "Inspector",
        order: 90,
        onSelect: (ctx) => {
          ctx.openPanel("builtin.inspector", "Inspector");
        },
      });

      api.registerCommand?.({
        id: "inspector",
        description: "Open session protocol inspector",
        run: (ctx) => {
          ctx.openPanel("builtin.inspector", "Inspector");
        },
      });
    },
  };
}
