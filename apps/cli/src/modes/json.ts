import type { LocalHostHandle } from "@duya/client/host";
import { CODING_PROTOCOL_ID, type CodingStateEntryData } from "@duya/agent-coding/protocol";
import { buildCodingGrants } from "../grants.js";

export interface JsonModeOptions {
  host: LocalHostHandle;
  cwd: string;
  prompt: string;
  actorId?: string | null;
  autoApproveProcess?: boolean;
}

function emitJson(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export async function runJsonMode(options: JsonModeOptions): Promise<void> {
  let actorId = options.actorId ?? null;
  if (!actorId) {
    const spawned = await options.host.sessions.createSession({
      harnessSpec: { type: "template", name: options.host.codingHarnessName },
      protocol: CODING_PROTOCOL_ID,
      mounts: [{ virtual_path: "/workspace", host_path: options.cwd, mode: "read_write" }],
      grants: buildCodingGrants({ autoApproveProcess: options.autoApproveProcess }),
    });
    actorId = spawned.actor_id;
  }

  const session = await options.host.sessions.openSession(actorId);
  const baselineEntries = session.store.getSnapshot().entries.length;
  let emittedEntries = baselineEntries;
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
            const d = entry.data as unknown as CodingStateEntryData;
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
