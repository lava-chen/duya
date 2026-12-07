import type { EnvironmentBinding } from "@duya-ai/protocol";
import readline from "node:readline";
import { createLocalWorkspaceBinding } from "@duya/client";
import { type OpenSessionHandle } from "../agent-session.js";
import type { PresentedHost } from "../agent-session.js";
import type { CliDistributionContext } from "../distribution.js";
import type { GrantSpec } from "@duya-ai/protocol";

export interface PrintModeOptions {
  host: PresentedHost;
  codec: CliDistributionContext["codec"];
  cwd: string;
  environment?: EnvironmentBinding;
  prompt: string | null;
  actorId?: string | null;
  grants: GrantSpec[];
  harnessName?: string | null;
  protocol?: string | null;
  traits?: ReadonlyArray<string>;
}

async function runSingleTurn(session: OpenSessionHandle, promptText: string, codec: PrintModeOptions["codec"]): Promise<void> {
  const printedLengths = new Map<string, number>();
  const initial = session.store.getSnapshot();
  const baselineEntries = initial.entries.length;
  const existingTraps = new Set(initial.pendingTraps.map((trap) => trap.trap_id));
  let channelSeq: number | undefined;

  await new Promise<void>((resolve, reject) => {
    const update = () => {
      const snap = session.store.getSnapshot();
      for (const stream of Object.values(snap.ephemeralByCallId)) {
        const text = stream.kind === "model" ? stream.text : stream.kind === "process" ? stream.stdout : "";
        const printed = printedLengths.get(stream.callId) ?? 0;
        if (text.length > printed) {
          process.stdout.write(text.slice(printed));
          printedLengths.set(stream.callId, text.length);
        }
      }

      const newEntries = snap.entries.slice(baselineEntries);
      const turn = channelSeq === undefined ? undefined : codec.submittedTurn(newEntries, channelSeq);
      const doneTurn = turn?.status === "completed" ? turn.assistant : undefined;
      if (doneTurn?.kind === "assistant") {
        const { data } = doneTurn;
        const text = (data.content ?? []).flatMap(block => block.type === "text" ? [block.text] : []).join("");
        process.stdout.write(text.slice(printedLengths.get(data.sourceCallId) ?? 0));
        process.stdout.write("\n");
        unsub();
        resolve();
        return;
      }

      if (turn && (turn.status === "cancelled" || turn.status === "failed")) {
        const d = turn.note;
        if (turn.status === "failed") {
          const msg =
            d?.kind === "note" ? d.message ?? "Model turn failed" : "Model turn failed";
          unsub();
          reject(new Error(msg));
          return;
        }
        process.stdout.write("\n[cancelled]\n");
        unsub();
        resolve();
        return;
      }

      for (const trap of snap.pendingTraps) {
        if (existingTraps.has(trap.trap_id)) continue;
        existingTraps.add(trap.trap_id);
        const hint = `Approval required for ${trap.resource}:${trap.action}. Open the session with duya tui --actor ${session.actorId}`;
        if (trap.actor_id !== session.actorId) {
          // The parent may be waiting for this child. Report the trap without
          // treating it as the end of the submitted parent turn.
          process.stderr.write(`\n${hint} (child ${trap.actor_id}).\n`);
          continue;
        }
        unsub();
        reject(new Error(hint));
        return;
      }
    };
    const unsub = session.store.subscribe(update);

    session
      .send(codec.encodeInput(promptText))
      .then(result => { channelSeq = result.seq; update(); })
      .catch((err) => {
        unsub();
        reject(err);
      });
  });
}

export async function runPrintMode(options: PrintModeOptions): Promise<void> {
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
  try {
    if (options.prompt !== null) {
      await runSingleTurn(session, options.prompt, options.codec);
    } else {
      process.stderr.write(`Duya CLI (actor=${actorId}, cwd=${options.cwd})\n`);
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      for await (const line of rl) {
        const text = line.trim();
        if (!text) continue;
        if (text === "/exit" || text === "/quit") break;
        await runSingleTurn(session, text, options.codec);
      }
    }
  } finally {
    await session.close();
  }
}
