import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateDreamingPlugin } from "@duya/agent-dreaming/plugin";
import { isolatedSpec } from "@duya/agent-dreaming/runtime";
import type { KernelClient } from "@duya-ai/client-sdk";
import { startAutoDreamChecks } from "./auto.js";

/** Product composition root: the plugin never reads a project policy by itself. */
export async function startCliDreamingService(host: { client: KernelClient; dataDir: string; socketPath: string },
  options: { cwd: string; signal: AbortSignal; active: () => boolean; notify: (message: string) => void;
    setTrigger: (trigger: (() => void) | undefined) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "duya-dreaming-plugin-"));
  const prefix = `/ext/dreaming-${randomUUID().replaceAll("-", "")}/`;
  try {
    return await activateDreamingPlugin({
      registerProvider: input => host.client.resources.registerProvider(input),
      unregisterProvider: value => host.client.resources.unregisterProvider(value),
      async startServices(signal) {
        if (!options.active() || signal.aborted) throw new Error("Dreaming plugin is not enabled");
        const template = process.platform === "linux" ? `duya-reflect-${randomUUID()}` : undefined;
        if (template) {
          const bundle = readFileSync(new URL(import.meta.resolve("@duya/agent-dreaming/reflect-worker-bundle")), "utf8");
          await host.client.harnesses.register(template, isolatedSpec(bundle));
        }
        try {
          signal.throwIfAborted();
          const checks = startAutoDreamChecks(host, options.cwd, options.notify, options.active, template);
          options.setTrigger(checks.trigger);
          return async () => {
            options.setTrigger(undefined);
            try { await checks.close(); }
            finally { if (template) await host.client.harnesses.unregister(template); }
          };
        } catch (error) {
          if (template) await host.client.harnesses.unregister(template);
          throw error;
        }
      },
      closeStores: () => rm(directory, { recursive: true, force: true }),
    }, { prefix, resource: prefix + "memory", socketPath: join(directory, "provider.sock"),
      bindings: new Map(), signal: options.signal });
  } catch (error) {
    if (!(error instanceof AggregateError)) await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
