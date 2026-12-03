import { formatModelProfileLabel, type LocalHostHandle } from "@duya/client/host";

export async function runAgentCommand(
  host: LocalHostHandle,
  argv: string[],
): Promise<void> {
  const sub = argv[0] ?? "list";
  if (sub !== "list") {
    throw new Error(`Unknown agent subcommand: ${sub}`);
  }
  const { resources } = await host.client.resources.list("/models");
  process.stdout.write(
    `Registered harnesses: ${host.registeredHarnesses.length > 0 ? host.registeredHarnesses.join(", ") : "(none)"}\n`,
  );
  process.stdout.write(`Default harness: ${host.defaultHarnessName ?? "(none)"}\n`);
  process.stdout.write("Model profiles:\n");
  for (const p of host.profiles) {
    const mounted = resources.some((r) => r.resource === `/models/${p.id}`);
    const label = formatModelProfileLabel(p);
    process.stdout.write(
      `  - ${p.id}\t${label.protocol}:${label.upstreamModel}\t${mounted ? "mounted" : "unmounted"}\n`,
    );
  }
}
