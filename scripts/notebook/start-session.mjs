import { randomUUID } from "node:crypto";
import { connectClient } from "@duya-ai/client-sdk";
import { notebookModelGrants, resolveNotebookHarness } from "@duya/agent-notebook";

const socket = process.argv[2] ?? process.env.DUYA_KERNEL_SOCKET;
if (!socket) throw new Error("Usage: node scripts/notebook/start-session.mjs <kernel-socket>");
const client = await connectClient(socket);
try {
  const grants = notebookModelGrants();
  const { resources } = await client.resources.list("/models/");
  const missing = grants.filter(({ resource_pattern }) => !resources.some(resource => resource.resource === resource_pattern && resource.action === "complete"));
  if (missing.length) throw new Error(`Set up model profiles first: ${missing.map(grant => grant.resource_pattern).join(", ")}`);
  const { name, spec } = resolveNotebookHarness();
  await client.harnesses.register(name, spec);
  const { actor_id } = await client.actors.spawn({ harness_spec: { type: "template", name }, protocol: "duya.notebook/v1",
    grants, metadata: { title: "Notebook writing assistance" }, idempotency_key: `notebook:${randomUUID()}` });
  process.stdout.write(`${actor_id}\n`);
} finally {
  client.close();
}
