import type { LocalHostHandle } from "@duya/client/host";

export async function runPluginCommand(
  host: LocalHostHandle,
  argv: string[],
): Promise<void> {
  const sub = argv[0] ?? "list";
  if (sub !== "list") {
    throw new Error(`Unknown plugin subcommand: ${sub}`);
  }
  const { resources } = await host.client.resources.list("/ext");
  if (resources.length === 0) {
    process.stdout.write("No external /ext/* plugin or MCP providers mounted.\n");
    return;
  }
  for (const r of resources) {
    process.stdout.write(`${r.resource}\t${r.action}\t${r.description ?? ""}\n`);
  }
}
