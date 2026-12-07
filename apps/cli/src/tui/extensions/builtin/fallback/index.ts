import type { ActorRecord, JournalEvent, StateEntryRecord, TrapRecord } from "@duya-ai/protocol";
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
import { compactJson, truncateCols } from "../../../theme.js";

export interface FallbackProtocolState {
  readonly actorId: string;
  readonly actor: ActorRecord | null;
  readonly entries: readonly StateEntryRecord[];
  readonly events: readonly JournalEvent[];
  readonly traps: readonly TrapRecord[];
  readonly scrollOffset: number;
  readonly unreadUpdates: number;
  readonly error: string | null;
}

/**
 * Generic read-only event timeline fallback extension (`protocol: "*"`).
 * Rendered whenever an actor's protocol has no specialized `TuiProtocolExtension`.
 */
export function createFallbackProtocolExtension(): TuiProtocolExtension<FallbackProtocolState> {
  return {
    protocol: "*",
    id: "builtin.protocol.fallback",
    order: 1000,

    async attach(
      ctx: TuiProtocolAttachContext<FallbackProtocolState>,
    ): Promise<TuiProtocolSession<FallbackProtocolState>> {
      let state: FallbackProtocolState = {
        actorId: ctx.actorId,
        actor: null,
        entries: [],
        events: [],
        traps: [],
        scrollOffset: 0,
        unreadUpdates: 0,
        error: null,
      };
      const listeners = new Set<() => void>();
      const seenEventKeys = new Set<string>();
      const seenEntryIds = new Set<string>();
      let closed = false;
      let watchHandle: { unwatch(): Promise<void> } | null = null;
      let entryCursor = 0;

      const emit = () => {
        for (const listener of listeners) listener();
        ctx.invalidate();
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
          const freshEntries = entriesReply.entries.filter((e) => {
            if (seenEntryIds.has(e.entry_id)) return false;
            seenEntryIds.add(e.entry_id);
            return true;
          });
          state = {
            ...state,
            actor,
            entries: [...state.entries, ...freshEntries],
            traps: trapsReply.traps,
            error: null,
          };
          emit();
        } catch (err) {
          if (closed) return;
          state = {
            ...state,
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
            include_ephemeral: false,
            include_children: false,
          },
          {
            onEvent: (event) => {
              if (closed) return;
              const key = `${event.actor_id}:${event.seq}`;
              if (seenEventKeys.has(key)) return;
              seenEventKeys.add(key);
              state = {
                ...state,
                events: [...state.events, event],
                unreadUpdates: state.scrollOffset > 0 ? state.unreadUpdates + 1 : state.unreadUpdates,
              };
              emit();
              if (event.event_type === "CHECKPOINT_COMMITTED" || event.event_type === "ACTOR_TERMINATED") {
                void hydrate();
              }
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
      const proto =
        state.actor?.metadata &&
        typeof state.actor.metadata === "object" &&
        !Array.isArray(state.actor.metadata) &&
        typeof (state.actor.metadata as Record<string, unknown>).protocol === "string"
          ? String((state.actor.metadata as Record<string, unknown>).protocol)
          : "unregistered";
      const status = state.actor?.status ?? "UNKNOWN";
      const cp = state.actor?.latest_cp_seq ?? 0;
      return [
        {
          spans: [
            {
              text: truncateCols(
                `${state.actorId.slice(0, 12)} · ${proto} · ${status} · cp:${cp} · Read-Only Event Timeline`,
                layout.width,
              ),
              style: { fg: "muted", bold: true },
            },
          ],
        },
      ];
    },

    renderMain(state, layout): StyledLine[] {
      if (state.error && state.events.length === 0 && state.entries.length === 0) {
        return [{ spans: [{ text: `Error: ${state.error}`, style: { fg: "error" } }] }];
      }

      const timeline: StyledLine[] = [];
      for (const entry of state.entries) {
        timeline.push({
          spans: [
            { text: `E#${entry.entry_seq} `, style: { fg: "accent", bold: true } },
            { text: `${entry.kind} `, style: { bold: true } },
            {
              text: compactJson(entry.data, Math.max(16, layout.width - entry.kind.length - 12)),
              style: { fg: "muted" },
            },
          ],
        });
      }
      for (const evt of state.events) {
        timeline.push({
          spans: [
            { text: `J#${evt.seq} `, style: { fg: "thinking" } },
            { text: `${evt.event_type} `, style: { fg: "text" } },
            {
              text: compactJson(evt.payload, Math.max(16, layout.width - evt.event_type.length - 12)),
              style: { fg: "muted" },
            },
          ],
        });
      }
      for (const trap of state.traps) {
        timeline.push({
          spans: [
            { text: `[TRAP:${trap.status}] `, style: { fg: "warning", bold: true } },
            {
              text: truncateCols(`${trap.resource}.${trap.action} (${trap.trap_id})`, layout.width - 16),
              style: { fg: "warning" },
            },
          ],
        });
      }
      if (timeline.length === 0) {
        return [{ spans: [{ text: "(no events recorded yet)", style: { fg: "muted" } }] }];
      }

      const h = Math.max(1, layout.height);
      const maxOffset = Math.max(0, timeline.length - h);
      const offset = Math.min(state.scrollOffset, maxOffset);
      const end = timeline.length - offset;
      const start = Math.max(0, end - h);
      return timeline.slice(start, end);
    },

    handleInput(
      _state: FallbackProtocolState,
      _text: string,
      ctx: TuiProtocolCommandContext<FallbackProtocolState>,
    ): boolean {
      ctx.showNotice("Read-only fallback timeline: this protocol has no interactive composer.");
      return true;
    },

    handleKey(
      _state: FallbackProtocolState,
      key: TuiProtocolKeyEvent,
      ctx: TuiProtocolCommandContext<FallbackProtocolState>,
    ): boolean {
      if (key.name === "pageup" || key.name === "up" || key.sequence === "k") {
        const step = key.name === "pageup" ? 8 : 2;
        ctx.setState((prev) => ({ ...prev, scrollOffset: prev.scrollOffset + step }));
        return true;
      }
      if (key.name === "pagedown" || key.name === "down" || key.sequence === "j") {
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
      return false;
    },
  };
}

export function createFallbackProtocolTuiExtension(): TuiExtension {
  return {
    name: "builtin.protocol.fallback",
    order: 1000,
    register(api) {
      api.registerProtocolExtension?.(createFallbackProtocolExtension());
    },
  };
}
