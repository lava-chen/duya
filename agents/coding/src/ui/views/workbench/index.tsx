import React from "react";
import type { UiExtension } from "../../extensions/types";
import styles from "./session-list.module.css";
import { visibleSessionTitle } from "../../workbench/session-title";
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
        localizeTitle: (locale) => locale.toLowerCase().startsWith("zh") ? "会话" : "Sessions",
        render: (ctx) => (
          <div className={styles.sessions}>
            {ctx.createSession && (
              <button type="button" onClick={() => void ctx.createSession?.()} className={styles.row}>
                + New Session
              </button>
            )}
            {ctx.sessions.length === 0
              ? <p className={styles.empty}>No sessions</p>
              : ctx.sessions.map((session) => {
                const active = session.actorId === ctx.activeActorId;
                const title = visibleSessionTitle(session.title, active ? ctx.activeProjection : null)
                  || session.actorId.slice(0, 12);
                return (
                  <button key={session.actorId} type="button" className={styles.row}
                    onClick={() => void ctx.selectSession?.(session.actorId)}
                    aria-current={active ? "true" : undefined} title={title}>
                    {title}
                  </button>
                );
              })}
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
