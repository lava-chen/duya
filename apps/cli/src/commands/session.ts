import type { LocalHostHandle } from "@duya/client/host";
import { CODING_PROTOCOL_ID } from "@duya/harness/agents/coding/protocol";
import { buildCodingGrants } from "../grants.js";

export async function runSessionCommand(
  host: LocalHostHandle,
  argv: string[],
  opts: { cwd: string; yolo: boolean },
): Promise<void> {
  const sub = argv[0] ?? "list";

  if (sub === "list") {
    const list = await host.sessions.listSessionSummaries();
    if (list.length === 0) {
      process.stdout.write("No sessions.\n");
      return;
    }
    for (const s of list) {
      const forkTag = s.forkedFromActorId ? `\tfork:${s.forkedFromActorId.slice(0, 8)}` : "";
      process.stdout.write(
        `${s.actorId}\t${s.status}\tcp=${s.cpSeq}\t${s.protocol ?? "raw"}\t${s.workspace ?? "-"}${forkTag}\n`,
      );
    }
    return;
  }

  if (sub === "new") {
    const spawned = await host.sessions.createSession({
      harnessSpec: { type: "template", name: host.codingHarnessName },
      protocol: CODING_PROTOCOL_ID,
      mounts: [{ virtual_path: "/workspace", host_path: opts.cwd, mode: "read_write" }],
      grants: buildCodingGrants({ autoApproveProcess: opts.yolo }),
    });
    process.stdout.write(`${spawned.actor_id}\n`);
    return;
  }

  if (sub === "show") {
    const actorId = argv[1];
    if (!actorId) throw new Error("Usage: duya session show <actor_id>");
    const [{ actor }, entries] = await Promise.all([
      host.client.actors.get(actorId),
      host.client.actors.entries({ actor_id: actorId }),
    ]);
    process.stdout.write(`${JSON.stringify({ actor, entries }, null, 2)}\n`);
    return;
  }

  if (sub === "fork") {
    const actorId = argv[1];
    const cpArg = argv[2] ? Number(argv[2]) : null;
    if (!actorId) throw new Error("Usage: duya session fork <actor_id> [cp_seq]");
    const forked = await host.sessions.forkSession(actorId, {
      atCpSeq: cpArg && Number.isInteger(cpArg) && cpArg > 0 ? cpArg : null,
    });
    process.stdout.write(`${forked.actor_id}\n`);
    return;
  }

  if (sub === "cancel") {
    const actorId = argv[1];
    if (!actorId) throw new Error("Usage: duya session cancel <actor_id>");
    const res = await host.client.actors.signal(actorId, "CANCEL", "cli_cancel");
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return;
  }

  throw new Error(`Unknown session subcommand: ${sub}`);
}
