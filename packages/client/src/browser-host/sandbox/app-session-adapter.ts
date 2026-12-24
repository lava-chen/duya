import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { AppArtifactBinding, TrustedAppPortAdapter } from "@duya-ai/client-sdk/app";

export interface AppSessionPolicy {
  /** Reviewed Host metadata, never read from an iframe request. */
  readonly binding: AppArtifactBinding;
  /** Returns the currently approved identity from trusted Host state, not from the UI. */
  readApprovedBinding(): Promise<AppArtifactBinding | null>;
  /**
   * Host-owned atomic admission/spawn of an Actor pinned to this exact artifact.
   * Its launcher MUST verify on every wake. Mutable named-template spawn cannot
   * satisfy this contract. This sandbox adapter intentionally cannot spawn itself.
   */
  createPinnedActor(binding: AppArtifactBinding): Promise<string>;
  /** Revalidates actor-to-artifact lineage, current approval and revocation. */
  authorizeActor(actorId: string, binding: AppArtifactBinding): Promise<boolean>;
  commands: readonly string[];
  events: readonly string[];
  /** Consumes one admission in the Host's shared app budget. No per-frame reset. */
  consumeCreationAdmission(): Promise<boolean>;
}

export function createAppSessionAdapter(kernel: KernelClient, policy: AppSessionPolicy): TrustedAppPortAdapter {
  const binding = Object.freeze({ ...policy.binding });
  const commands = new Set(policy.commands);
  const events = new Set(policy.events);

  return {
    async create() {
      if (!await policy.consumeCreationAdmission()) throw new Error("No Actor admission remains");
      const approved = await policy.readApprovedBinding();
      if (!approved || approved.pluginId !== binding.pluginId || approved.version !== binding.version ||
          approved.artifactIntegrity !== binding.artifactIntegrity || approved.htmlSha256 !== binding.htmlSha256) {
        throw new Error("App artifact approval changed");
      }
      return policy.createPinnedActor(binding);
    },
    async disposeUndelivered(actorId) {
      await kernel.actors.signal(actorId, "KILL", "app_create_not_delivered");
    },
    async send(actorId, command, data) {
      if (!commands.has(command) || !await policy.authorizeActor(actorId, binding)) throw new Error("Command not granted");
      await kernel.channels.send({
        actor_id: actorId,
        payload: { protocol: "duya.app/v1", command, data },
        idempotency_key: crypto.randomUUID(),
      });
    },
    async poll(actorId, after) {
      if (!await policy.authorizeActor(actorId, binding)) throw new Error("Actor not authorized");
      const { entries } = await kernel.actors.entries({ actor_id: actorId, after_seq: after, limit: 32 });
      return {
        next: entries.at(-1)?.entry_seq ?? after,
        events: entries.flatMap(entry => {
          if (entry.kind !== "app.event" || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) return [];
          const { name, data } = entry.data;
          return typeof name === "string" && events.has(name) && data !== undefined ? [{ name, data }] : [];
        }),
      };
    },
  };
}
