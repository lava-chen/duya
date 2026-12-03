import type { EnvironmentBinding } from "@duya/protocol";
import { createLocalWorkspaceBinding } from "@duya/client";
import type { LocalHostHandle } from "@duya/client/host";
import type { ConversationStateEntryData } from "@duya/harness/traits/conversation";
import type { GrantSpec } from "@duya/protocol";

export interface JsonModeOptions {
  host: LocalHostHandle;
  cwd: string;
  environment?: EnvironmentBinding;
  prompt: string;
  actorId?: string | null;
  grants: GrantSpec[];
  harnessName?: string | null;
  protocol?: string | null;
  traits?: ReadonlyArray<string>;
}

function emitJson(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export async function runJsonMode(options: JsonModeOptions): Promise<void> {
  let actorId = options.actorId ?? null;
  if (!actorId) {
    const harnessName = options.harnessName ?? options.host.defaultHarnessName;
    if (!harnessName) {
      throw new Error("No agent harness registered. Install or enable a harness plugin.");
    }
    const spawned = await options.host.sessions.createSession({
      harnessSpec: { type: "template", name: harnessName },
      protocol: options.protocol ?? null,
      traits: options.traits ? [...options.traits] : [],
      mounts: [{ virtual_path: "/workspace", host_path: options.cwd, mode: "read_write" }],
      environment: options.environment ?? createLocalWorkspaceBinding(options.cwd),
      grants: options.grants,
    });
    actorId = spawned.actor_id;
  }

  const session = await options.host.sessions.openSession(actorId);
  const initial = session.store.getSnapshot();
  const existingTraps = new Set(initial.pendingTraps.map((trap) => trap.trap_id));
  let emittedEntries = initial.entries.length;
  const emittedDeltaLens = new Map<string, number>();

  try {
    await new Promise<void>((resolve, reject) => {
      const unsub = session.store.subscribe(() => {
        const snap = session.store.getSnapshot();
        for (const eph of Object.values(snap.ephemeralByCallId)) {
          const prevLen = emittedDeltaLens.get(eph.callId) ?? 0;
          const totalLen = eph.text.length + eph.stdout.length + eph.stderr.length;
          if (totalLen > prevLen) {
            emittedDeltaLens.set(eph.callId, totalLen);
            emitJson({
              type: "delta",
              actorId,
              callId: eph.callId,
              kind: eph.kind,
              text: eph.text,
              stdout: eph.stdout,
              stderr: eph.stderr,
            });
          }
        }

        while (emittedEntries < snap.entries.length) {
          const entry = snap.entries[emittedEntries++]!;
          emitJson({ type: "entry", actorId, entry });
          if (entry.kind === "conversation.assistant_turn") {
            const d = entry.data as unknown as ConversationStateEntryData;
            if (d.kind === "conversation.assistant_turn" && d.stopReason !== "tool_use") {
              emitJson({ type: "done", actorId, stopReason: d.stopReason, entryCount: snap.entries.length });
              unsub();
              resolve();
              return;
            }
          }
          if (entry.kind === "common.system_note") {
            const d = entry.data as { reason?: string } | null;
            if (d?.reason === "cancelled" || d?.reason === "error") {
              emitJson({
                type: "done",
                actorId,
                stopReason: d.reason,
                entryCount: snap.entries.length,
              });
              unsub();
              resolve();
              return;
            }
          }
        }

        const trap = snap.pendingTraps.find((item) => !existingTraps.has(item.trap_id));
        if (trap) {
          emitJson({ type: "approval_required", actorId, trapId: trap.trap_id, resource: trap.resource, action: trap.action });
          unsub();
          resolve();
        }
      });

      session
        .send({ kind: "user_msg", content: [{ type: "text", text: options.prompt }] })
        .catch((err) => {
          unsub();
          reject(err);
        });
    });
  } finally {
    await session.close();
  }
}
