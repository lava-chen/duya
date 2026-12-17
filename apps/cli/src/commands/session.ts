import type { EnvironmentBinding } from "@duya-ai/protocol";
import { createLocalWorkspaceBinding } from "@duya/client";
import type { LocalHostHandle } from "@duya/client/host";
import type { GrantSpec, MountSpec } from "@duya-ai/protocol";
import type { CreateSessionInput } from "@duya/plugin/session";
import { withMarketplaceSkills } from "./marketplace-session.js";

export async function runSessionCommand(
  host: LocalHostHandle,
  argv: string[],
  opts: {
    cwd: string;
  environment?: EnvironmentBinding;
    grants: GrantSpec[];
    harnessName?: string | null;
    protocol?: string | null;
    traits?: ReadonlyArray<string>;
    pluginSkillMounts?: () => Promise<readonly MountSpec[]>;
  },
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
    const harnessName = opts.harnessName ?? host.defaultHarnessName;
    if (!harnessName) {
      throw new Error("No agent harness registered. Install or enable a harness plugin.");
    }
    const input: CreateSessionInput = {
      harnessSpec: { type: "template", name: harnessName },
      protocol: opts.protocol ?? null,
      traits: opts.traits ? [...opts.traits] : [],
      mounts: opts.environment && opts.environment.environment.kind !== "local" ? [] : [{ virtual_path: "/workspace", host_path: opts.cwd, mode: "read_write" }],
      environment: opts.environment ?? createLocalWorkspaceBinding(opts.cwd),
      grants: opts.grants,
    };
    const spawned = await host.sessions.createSession(opts.pluginSkillMounts
      ? await withMarketplaceSkills(input, opts.pluginSkillMounts) : input);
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

  if (sub === "rewind") {
    const actorId = argv[1];
    const cpArg = argv[2] !== undefined ? Number(argv[2]) : Number.NaN;
    if (!actorId || !Number.isInteger(cpArg) || cpArg < 0) {
      throw new Error("Usage: duya session rewind <actor_id> <cp_seq>");
    }
    const rewound = await host.sessions.rewindSession(actorId, { toCpSeq: cpArg });
    process.stdout.write(`${JSON.stringify(rewound)}\n`);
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
