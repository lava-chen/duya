import { rawPresentation } from "@duya/client";
import type { ProjectionAction, SessionProjection } from "@duya/plugin/session";
import type { StyledLine } from "../../../engine/index.js";
import type {
  TuiExtension,
  TuiProtocolAttachContext,
  TuiProtocolCommandContext,
  TuiProtocolExtension,
  TuiProtocolKeyEvent,
  TuiProtocolRenderLayout,
  TuiProtocolSession,
} from "../../types.js";
import { LineDocument } from "../../../rendering/document.js";
import { timelineBlocks } from "../../../rendering/styled-timeline.js";
import type { TuiExtensionRegistry } from "../../../runtime/registry.js";
import { compactJson, truncateCols } from "../../../theme.js";

export const CONVERSATION_PROTOCOL_ID = "duya.conversation/v1" as const;

export interface ConversationProtocolState {
  readonly projection: SessionProjection;
  readonly scrollOffset: number;
  readonly unreadUpdates: number;
  readonly loading: boolean;
  readonly error: string | null;
}

/**
 * Protocol-level activity for the generic conversation extension.
 *
 * This extension deliberately has no agent turn semantics, so it reads the
 * Kernel actor status rather than importing an agent's turn-state entries.
 */
function isActorActive(projection: SessionProjection): boolean {
  return projection.status === "ACTIVE" || projection.status === "STARTING";
}

function makeKey(prefix: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${rand}`;
}

export function createConversationProtocolExtension(
  getRegistry?: () => TuiExtensionRegistry,
): TuiProtocolExtension<ConversationProtocolState> {
  const doc = new LineDocument();

  return {
    protocol: CONVERSATION_PROTOCOL_ID,
    traits: [CONVERSATION_PROTOCOL_ID],
    id: "builtin.protocol.conversation",
    order: 20,
    slashCommands: [
      { id: "cancel", description: "Cancel active turn" },
      { id: "approve", description: "Approve pending trap" },
      { id: "deny", description: "Deny pending trap" },
    ],

    async attach(
      ctx: TuiProtocolAttachContext<ConversationProtocolState>,
    ): Promise<TuiProtocolSession<ConversationProtocolState>> {
      let state: ConversationProtocolState = {
        projection: rawPresentation.initialize(
          ctx.actorId,
          ctx.protocol ?? CONVERSATION_PROTOCOL_ID,
          "CREATED",
          [...ctx.traits],
        ),
        scrollOffset: 0,
        unreadUpdates: 0,
        loading: true,
        error: null,
      };
      const listeners = new Set<() => void>();
      let closed = false;
      let watchHandle: { unwatch(): Promise<void> } | null = null;
      let entryCursor = 0;
      let journalCursor = 0;

      const emit = () => {
        for (const listener of listeners) listener();
        ctx.invalidate();
      };

      const dispatchProjection = (
        action: ProjectionAction,
        countUpdate = false,
      ) => {
        const nextProj = rawPresentation.reduce(state.projection, action);
        if (nextProj !== state.projection) {
          state = {
            ...state,
            projection: nextProj,
            unreadUpdates:
              countUpdate && state.scrollOffset > 0
                ? state.unreadUpdates + 1
                : state.unreadUpdates,
          };
          emit();
        }
      };

      const hydrate = async () => {
        try {
          const [{ actor }, entriesReply, trapsReply] = await Promise.all([
            ctx.host.getActor(ctx.actorId),
            ctx.host.getEntries({ actor_id: ctx.actorId, after_seq: entryCursor || null }),
            ctx.host.listTraps(ctx.actorId, "OPEN"),
          ]);
          if (closed) return;
          entryCursor = Math.max(entryCursor, entriesReply.actor_last_entry_seq);
          journalCursor = Math.max(journalCursor, actor.last_journal_seq);
          let nextProj = rawPresentation.reduce(state.projection, {
            type: "actor_synced",
            actor,
          });
          nextProj = rawPresentation.reduce(nextProj, {
            type: "entries_synced",
            reply: entriesReply,
          });
          nextProj = rawPresentation.reduce(nextProj, {
            type: "traps_synced",
            traps: trapsReply.traps,
          });
          state = {
            ...state,
            projection: nextProj,
            loading: false,
            error: null,
          };
          emit();
        } catch (err) {
          if (closed) return;
          state = {
            ...state,
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          };
          emit();
        }
      };

      const startWatch = async () => {
        await watchHandle?.unwatch().catch(() => {});
        watchHandle = await ctx.host.watchJournal(
          {
            actor_id: ctx.actorId,
            from_seq: 0,
            include_ephemeral: true,
            include_children: false,
          },
          {
            onEvent: (event) => {
              if (closed || event.actor_id !== ctx.actorId || event.seq <= journalCursor) return;
              journalCursor = event.seq;
              dispatchProjection({ type: "journal_event", event }, true);
              const name = event.event_type;
              if (
                name === "CHECKPOINT_COMMITTED" ||
                name === "ACTOR_PARKED" ||
                name === "ACTOR_TERMINATED"
              ) {
                void ctx.host
                  .getEntries({ actor_id: ctx.actorId, after_seq: entryCursor })
                  .then((reply) => {
                    if (closed) return;
                    entryCursor = Math.max(entryCursor, reply.actor_last_entry_seq);
                    dispatchProjection({ type: "entries_synced", reply }, true);
                  })
                  .catch(() => {});
                void ctx.host
                  .getActor(ctx.actorId)
                  .then(({ actor }) => {
                    if (!closed) dispatchProjection({ type: "actor_synced", actor });
                  })
                  .catch(() => {});
              } else if (name === "TRAP_RAISED" || name === "TRAP_RESOLVED") {
                void ctx.host
                  .listTraps(ctx.actorId, "OPEN")
                  .then(({ traps }) => {
                    if (!closed) dispatchProjection({ type: "traps_synced", traps });
                  })
                  .catch(() => {});
              }
            },
            onDelta: (push) => {
              if (closed || push.actor_id !== ctx.actorId) return;
              dispatchProjection({
                type: "delta",
                push: { frame: "push", kind: "delta", ...push },
              });
            },
            onEphemeral: (push) => {
              if (closed || push.actor_id !== ctx.actorId) return;
              dispatchProjection({
                type: "ephemeral",
                push: { frame: "push", kind: "ephemeral", coalesce: push.coalesce ?? false, ...push },
              });
            },
          },
        );
      };

      await hydrate();
      if (!closed) {
        await startWatch().catch(() => {});
      }

      return {
        getState: () => state,
        setState: (updater) => {
          state = typeof updater === "function" ? updater(state) : updater;
          emit();
        },
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onWheel: (direction) => {
          const step = 4;
          const nextOffset =
            direction === "up"
              ? state.scrollOffset + step
              : Math.max(0, state.scrollOffset - step);
          state = {
            ...state,
            scrollOffset: nextOffset,
            unreadUpdates: nextOffset === 0 ? 0 : state.unreadUpdates,
          };
          emit();
        },
        onReconnect: async () => {
          await hydrate();
          await startWatch().catch(() => {});
        },
        dispose: async () => {
          closed = true;
          listeners.clear();
          await watchHandle?.unwatch().catch(() => {});
          watchHandle = null;
        },
      };
    },

    renderHeader(state, layout): StyledLine[] {
      const proj = state.projection;
      // The generic extension has no agent turn semantics; it renders whatever
      // the projection declares and never imports an agent to interpret it.
      const running = isActorActive(proj);
      const modeLabel = layout.readonlyMode ? "Read-Only" : "Interactive";
      const statusText = running ? "RUNNING" : proj.status;
      const headerText = `${proj.actorId.slice(0, 12)} · ${proj.protocol ?? CONVERSATION_PROTOCOL_ID} · ${statusText} · cp:${proj.cpSeq} · ${modeLabel}`;
      return [
        {
          spans: [
            {
              text: truncateCols(headerText, layout.width),
              style: { fg: running ? "warning" : "accent", bold: true },
            },
          ],
        },
      ];
    },

    renderMain(state, layout): StyledLine[] {
      if (state.loading && state.projection.entries.length === 0) {
        return [{ spans: [{ text: "Loading conversation stream…", style: { fg: "muted" } }] }];
      }
      if (state.error && state.projection.entries.length === 0) {
        return [{ spans: [{ text: `Error: ${state.error}`, style: { fg: "error" } }] }];
      }
      const registry = getRegistry?.();
      const blocks = timelineBlocks(
        state.projection,
        layout.theme,
        layout.rawMode,
        layout.markdown,
        0,
        layout.linkContext,
        registry,
        layout.width,
      );
      doc.resize(Math.max(10, layout.width));
      doc.setBlocks(blocks);
      const bodyHeight = Math.max(1, layout.height);
      const total = doc.lineCount;
      const clampedOffset = Math.min(state.scrollOffset, Math.max(0, total - bodyHeight));
      const lines = doc.getLinesFromEnd(clampedOffset, bodyHeight);
      if (lines.length === 0) {
        return [
          {
            spans: [
              {
                text: layout.readonlyMode
                  ? "(no conversation entries yet)"
                  : "Type a message or / for commands",
                style: { fg: "muted" },
              },
            ],
          },
        ];
      }
      if (state.unreadUpdates > 0 && clampedOffset > 0 && lines.length > 0) {
        lines[lines.length - 1] = {
          spans: [
            {
              text: truncateCols(`↓ ${state.unreadUpdates} new update(s) · PageDown/End`, layout.width),
              style: { fg: "warning", bold: true },
            },
          ],
        };
      }
      return lines;
    },

    renderActionPill(state, layout): StyledLine[] {
      if (layout.readonlyMode) return [];
      const traps = state.projection.pendingTraps;
      if (traps.length === 0) return [];
      const trap = traps[0]!;
      return [
        {
          spans: [
            {
              text: truncateCols(
                `TRAP ${trap.resource}.${trap.action} ${compactJson(trap.prompt, Math.max(12, layout.width - 28))} · /approve /deny`,
                layout.width,
              ),
              style: { fg: "warning", bold: true },
            },
          ],
        },
      ];
    },

    async handleInput(
      state: ConversationProtocolState,
      text: string,
      ctx: TuiProtocolCommandContext<ConversationProtocolState>,
    ): Promise<boolean> {
      if (ctx.readonlyMode) {
        ctx.showNotice("Read-only view: switch to Coordinator composer to send messages.");
        return true;
      }
      const trimmed = text.trim();
      if (!trimmed) return true;
      return false;
    },

    async handleKey(
      state: ConversationProtocolState,
      key: TuiProtocolKeyEvent,
      ctx: TuiProtocolCommandContext<ConversationProtocolState>,
    ): Promise<boolean> {
      if (key.name === "pageup" || (ctx.readonlyMode && (key.name === "up" || key.sequence === "k"))) {
        const step = key.name === "pageup" ? 8 : 2;
        ctx.setState((prev) => ({ ...prev, scrollOffset: prev.scrollOffset + step }));
        return true;
      }
      if (key.name === "pagedown" || (ctx.readonlyMode && (key.name === "down" || key.sequence === "j"))) {
        const step = key.name === "pagedown" ? 8 : 2;
        ctx.setState((prev) => {
          const nextOffset = Math.max(0, prev.scrollOffset - step);
          return {
            ...prev,
            scrollOffset: nextOffset,
            unreadUpdates: nextOffset === 0 ? 0 : prev.unreadUpdates,
          };
        });
        return true;
      }
      if (key.name === "end") {
        ctx.setState((prev) => ({ ...prev, scrollOffset: 0, unreadUpdates: 0 }));
        return true;
      }
      if (!ctx.readonlyMode && isActorActive(state.projection) && key.name === "escape") {
        return false;
      }
      return false;
    },
  };
}

export function createConversationProtocolTuiExtension(
  getRegistry?: () => TuiExtensionRegistry,
): TuiExtension {
  return {
    name: "builtin.protocol.conversation",
    order: 20,
    register(api) {
      api.registerProtocolExtension?.(createConversationProtocolExtension(getRegistry));
    },
  };
}

export { makeKey };
