import type { LocalHostHandle } from "@duya/client/host";

export async function runKernelCommand(
  host: LocalHostHandle,
  argv: string[],
): Promise<void> {
  const sub = argv[0] ?? "status";
  if (sub === "status") {
    const health = await host.client.health();
    process.stdout.write(`${JSON.stringify({ socketPath: host.socketPath, ...health }, null, 2)}\n`);
    return;
  }
  if (sub === "model-services") {
    const result = await host.client.call("models.services.status", {});
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (sub === "resources") {
    const prefix = argv[1] ?? null;
    const res = await host.client.resources.list(prefix);
    for (const r of res.resources) {
      process.stdout.write(`${r.resource}\t${r.action}\t${r.description ?? ""}\n`);
    }
    return;
  }
  throw new Error(`Unknown kernel subcommand: ${sub}`);
}
