import type { EnvironmentBinding } from "@duya/protocol";
import readline from "node:readline";
import { createLocalWorkspaceBinding } from "@duya/client";
import { type OpenSessionHandle } from "../agent-session.js";
import type { PresentedHost } from "../agent-session.js";
import type { CliDistributionContext } from "../distribution.js";
import type { GrantSpec } from "@duya/protocol";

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

  await new Promise<void>((resolve, reject) => {
    const unsub = session.store.subscribe(() => {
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
      const completions = newEntries.map(codec.turnCompletion);
      const doneTurn = completions.find(result => result?.kind === "assistant");
      if (doneTurn?.kind === "assistant") {
        const { data } = doneTurn;
        const text = (data.content ?? []).flatMap(block => block.type === "text" ? [block.text] : []).join("");
        process.stdout.write(text.slice(printedLengths.get(data.sourceCallId) ?? 0));
        process.stdout.write("\n");
        unsub();
        resolve();
        return;
      }

      const note = completions.find(result => result?.kind === "note");
      if (note?.kind === "note") {
        const d = note;
        if (d.reason === "error") {
          const msg =
            d.message ?? "Model turn failed";
          unsub();
          reject(new Error(msg));
          return;
        }
        process.stdout.write("\n[cancelled]\n");
        unsub();
        resolve();
        return;
      }

      const trap = snap.pendingTraps.find((item) => !existingTraps.has(item.trap_id));
      if (trap) {
        unsub();
        reject(new Error(
          `Approval required for ${trap.resource}:${trap.action}. Open the session with duya tui --actor ${session.actorId}`,
        ));
      }
    });

    session
      .send(codec.encodeInput(promptText))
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
