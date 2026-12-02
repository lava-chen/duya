import readline from "node:readline";
import type { OpenSessionHandle } from "@duya/client";
import type { LocalHostHandle } from "@duya/client/host";
import { CODING_PROTOCOL_ID, type CodingStateEntryData } from "@duya/agent-coding/protocol";
import { buildCodingGrants } from "../grants.js";

export interface PrintModeOptions {
  host: LocalHostHandle;
  cwd: string;
  prompt: string | null;
  actorId?: string | null;
  autoApproveProcess?: boolean;
}

async function runSingleTurn(session: OpenSessionHandle, promptText: string): Promise<void> {
  let printedCallId: string | null = null;
  let printedLen = 0;
  const baselineEntries = session.store.getSnapshot().entries.length;

  await new Promise<void>((resolve, reject) => {
    const unsub = session.store.subscribe(() => {
      const snap = session.store.getSnapshot();
      for (const eph of Object.values(snap.ephemeralByCallId)) {
        if (eph.kind === "model" && eph.text.length > 0) {
          if (printedCallId !== eph.callId) {
            printedCallId = eph.callId;
            printedLen = 0;
          }
          if (eph.text.length > printedLen) {
            process.stdout.write(eph.text.slice(printedLen));
            printedLen = eph.text.length;
          }
        } else if (eph.kind === "process" && eph.stdout.length > 0) {
          if (printedCallId !== eph.callId) {
            printedCallId = eph.callId;
            printedLen = 0;
          }
          if (eph.stdout.length > printedLen) {
            process.stdout.write(eph.stdout.slice(printedLen));
            printedLen = eph.stdout.length;
          }
        }
      }

      const newEntries = snap.entries.slice(baselineEntries);
      const doneTurn = newEntries.find((e) => {
        if (e.kind !== "conversation.assistant_turn") return false;
        const data = e.data as CodingStateEntryData | null;
        return Boolean(
          data &&
            data.kind === "conversation.assistant_turn" &&
            data.stopReason !== "tool_use",
        );
      });
      if (doneTurn) {
        const data = doneTurn.data as unknown as Extract<
          CodingStateEntryData,
          { kind: "conversation.assistant_turn" }
        >;
        if (printedCallId !== data.sourceCallId) {
          for (const block of data.content ?? []) {
            if (block.type === "text") process.stdout.write(block.text);
          }
        }
        process.stdout.write("\n");
        unsub();
        resolve();
        return;
      }

      const note = newEntries.find((e) => {
        if (e.kind !== "common.system_note") return false;
        const d = e.data as { reason?: string } | null;
        return d?.reason === "cancelled" || d?.reason === "error";
      });
      if (note) {
        const d = note.data as { reason?: string; detail?: { message?: unknown } };
        if (d.reason === "error") {
          const msg =
            typeof d.detail?.message === "string" ? d.detail.message : "Model turn failed";
          unsub();
          reject(new Error(msg));
          return;
        }
        process.stdout.write("\n[cancelled]\n");
        unsub();
        resolve();
      }
    });

    session
      .send({ kind: "user_msg", content: [{ type: "text", text: promptText }] })
      .catch((err) => {
        unsub();
        reject(err);
      });
  });
}

export async function runPrintMode(options: PrintModeOptions): Promise<void> {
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
  try {
    if (options.prompt !== null) {
      await runSingleTurn(session, options.prompt);
    } else {
      process.stderr.write(`Duya CLI (actor=${actorId}, cwd=${options.cwd})\n`);
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      for await (const line of rl) {
        const text = line.trim();
        if (!text) continue;
        if (text === "/exit" || text === "/quit") break;
        await runSingleTurn(session, text);
      }
    }
  } finally {
    await session.close();
  }
}
