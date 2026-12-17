import type { EnvironmentBinding } from "@duya-ai/protocol";
import { createLocalWorkspaceBinding } from "@duya/client";
import type { OpenSessionHandle, PresentedHost } from "../agent-session.js";
import type { AgentSessionCodec } from "@duya/plugin/node";
import type { GrantSpec } from "@duya-ai/protocol";

export interface JsonModeOptions {
  host: PresentedHost;
  /** Agent-supplied codecs keyed by protocol id. */
  codecs: ReadonlyMap<string, AgentSessionCodec>;
  cwd: string;
  environment?: EnvironmentBinding;
  prompt: string;
  actorId?: string | null;
  grants: GrantSpec[];
  harnessName?: string | null;
  protocol?: string | null;
  traits?: ReadonlyArray<string>;
  /** Optional host setup for a newly created session, never for a resumed actor. */
  configureNewSession?: (session: OpenSessionHandle) => Promise<void>;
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
      mounts: options.environment && options.environment.environment.kind !== "local" ? [] : [{ virtual_path: "/workspace", host_path: options.cwd, mode: "read_write" }],
      environment: options.environment ?? createLocalWorkspaceBinding(options.cwd),
      grants: options.grants,
    });
    actorId = spawned.actor_id;
  }

  const session = await options.host.sessions.openSession(actorId);
  const sessionProtocol = session.store.getSnapshot().protocol ?? "";
  const codec = options.codecs.get(sessionProtocol);
  if (!codec) {
    await session.close();
    throw new Error(
      `No agent client module for protocol "${sessionProtocol || "(none)"}". ` +
      "Install an agent plugin that declares `agent.client`.",
    );
  }
  const initial = session.store.getSnapshot();
  const existingTraps = new Set(initial.pendingTraps.map((trap) => trap.trap_id));
  const existingInteractions = new Set((session.store.pendingInteractions?.() ?? []).map(request => request.id));
  let emittedEntries = initial.entries.length;
  const emittedDeltaLens = new Map<string, number>();
  let channelSeq: number | undefined;

  try {
    if (!options.actorId) await options.configureNewSession?.(session);
    await new Promise<void>((resolve, reject) => {
      const baselineEntries = emittedEntries;
      const update = () => {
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
        }

        const turn = channelSeq === undefined ? undefined : codec.submittedTurn(snap.entries.slice(baselineEntries), channelSeq);
        if (turn) {
          const stopReason = turn.assistant?.kind === "assistant" && turn.assistant.data
            ? turn.assistant.data.stopReason
            : turn.status;
          emitJson({ type: "done", actorId, turnId: turn.turnId, stopReason, entryCount: snap.entries.length });
          unsub();
          resolve();
          return;
        }

        const interaction = channelSeq === undefined ? undefined :
          session.store.pendingInteractions?.().find(request => !request.background && !existingInteractions.has(request.id));
        if (interaction) {
          emitJson({ type: "interaction_required", actorId, interactionId: interaction.id, uiKind: interaction.uiKind, toolName: interaction.toolName });
          unsub();
          resolve();
          return;
        }

        for (const trap of snap.pendingTraps) {
          if (existingTraps.has(trap.trap_id)) continue;
          existingTraps.add(trap.trap_id);
          emitJson({
            type: "approval_required", actorId, trapId: trap.trap_id, resource: trap.resource, action: trap.action,
            ...(trap.actor_id !== actorId ? { approvalActorId: trap.actor_id } : {}),
          });
          if (trap.actor_id !== actorId) continue;
          unsub();
          resolve();
          return;
        }
      };
      const unsub = session.store.subscribe(update);

      session
        .send(codec.encodeInput(options.prompt))
        .then(result => { channelSeq = result.seq; update(); })
        .catch((err) => {
          unsub();
          reject(err);
        });
    });
  } finally {
    await session.close();
  }
}
