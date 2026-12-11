import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ActorRecord, CapabilityGrant, ContractSlotBindingRecord, HarnessSpec } from "@duya-ai/protocol";
import { MemoryBindingRegistry } from "../binding-registry.mts";
import { activateDreamingPlugin, type DreamingPluginHost } from "../plugin.mts";
import { readMemorySessionReceipt, restoreMemoryContractSession, type MemorySessionReceipt } from "../host-session.mts";
import type { MemoryBindingRequest } from "../binding-registry.mts";

async function assertProtectedSocket(socketRoot: string, protectedPaths: readonly string[]) {
  const root = await realpath(socketRoot);
  const protectedRoots = await Promise.all(protectedPaths.map(path => realpath(path)));
  if (!protectedRoots.some(path => {
    const tail = relative(path, root);
    return !tail || (tail !== ".." && !tail.startsWith(".." + sep) && !isAbsolute(tail));
  })) throw new Error("Memory provider socket root is not protected");
  return root;
}

/** Host-owned service lifecycle; the caller supplies policy and scheduling. */
export async function startMemoryHostService(options: {
  registerProvider: DreamingPluginHost["registerProvider"];
  unregisterProvider: DreamingPluginHost["unregisterProvider"];
  startServices: DreamingPluginHost["startServices"];
  closeStores?: DreamingPluginHost["closeStores"];
  signal?: AbortSignal;
  /** Reuse a recorded prefix only after the former owner has disconnected. */
  prefix?: string;
  socketRoot?: string;
}) {
  const directory = await mkdtemp(join(options.socketRoot ?? tmpdir(), "duya-memory-provider-"));
  const prefix = options.prefix ?? `/ext/dreaming-${randomUUID().replaceAll("-", "")}/`;
  const resource = prefix + "memory";
  const bindings = new MemoryBindingRegistry();
  try {
    const service = await activateDreamingPlugin({
      registerProvider: options.registerProvider,
      unregisterProvider: options.unregisterProvider,
      startServices: options.startServices,
      async closeStores() {
        bindings.close();
        await options.closeStores?.();
        await rm(directory, { recursive: true, force: true });
      },
    }, { prefix, resource, socketPath: join(directory, "provider.sock"), bindings: bindings.bindings, signal: options.signal });
    return { ...service, prefix, resource, socketDirectory: directory, bindings };
  } catch (error) {
    if (!(error instanceof AggregateError)) await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** Recover one persisted session after acquiring its old provider prefix. */
export async function recoverMemoryHostSession(options: {
  actorId: string;
  spec: HarnessSpec;
  socketRoot: string;
  registerProvider: DreamingPluginHost["registerProvider"];
  unregisterProvider: DreamingPluginHost["unregisterProvider"];
  getActor(id: string): Promise<{ actor: ActorRecord }>;
  getGrants(id: string): Promise<{ grants: CapabilityGrant[] }>;
  register(name: string, spec: HarnessSpec, slots: Readonly<Record<string, ContractSlotBindingRecord>>): Promise<unknown>;
  /** The Host resolves current policy and owns every store returned by this plan. */
  resolve(actor: ActorRecord, receipt: MemorySessionReceipt): Promise<{
    contractSlots: Readonly<Record<string, ContractSlotBindingRecord>>;
    protectedPaths: readonly string[];
    authorize(actor: ActorRecord): Promise<readonly MemoryBindingRequest[]>;
    closeStores(): Promise<void>;
  }>;
}) {
  const { actor } = await options.getActor(options.actorId);
  const receipt = readMemorySessionReceipt(actor.metadata);
  if (!receipt || !/^\/ext\/dreaming-[0-9a-f]{32}\/memory$/.test(receipt.resource)) {
    throw new Error("Actor has no recoverable memory receipt");
  }
  const plan = await options.resolve(actor, receipt);
  let closed: Promise<void> | undefined;
  const closeStores = () => closed ??= plan.closeStores().catch(error => { closed = undefined; throw error; });
  let service: Awaited<ReturnType<typeof startMemoryHostService>> | undefined;
  try {
    const socketRoot = await assertProtectedSocket(options.socketRoot, plan.protectedPaths);
    const prefix = receipt.resource.slice(0, -"memory".length);
    service = await startMemoryHostService({
      prefix, socketRoot, registerProvider: options.registerProvider, unregisterProvider: options.unregisterProvider,
      startServices: async () => async () => {}, closeStores,
    });
    await restoreMemoryContractSession({
      actorId: options.actorId, receipt, spec: options.spec, contractSlots: plan.contractSlots,
      registry: service.bindings, protectedPaths: plan.protectedPaths, getActor: options.getActor,
      getGrants: options.getGrants, authorize: plan.authorize, register: options.register,
    });
    return service;
  } catch (error) {
    try { if (service) await service.close(); else await closeStores(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Memory recovery and cleanup failed"); }
    throw error;
  }
}

/** Restore another Actor on a provider already exclusively owned by this Host.
 * The Host retains ownership of the stores in the authorization plan.
 */
export async function attachRecoveredMemoryHostSession(options: {
  service: Awaited<ReturnType<typeof startMemoryHostService>>;
  actorId: string;
  spec: HarnessSpec;
  getActor(id: string): Promise<{ actor: ActorRecord }>;
  getGrants(id: string): Promise<{ grants: CapabilityGrant[] }>;
  register(name: string, spec: HarnessSpec, slots: Readonly<Record<string, ContractSlotBindingRecord>>): Promise<unknown>;
  resolve(actor: ActorRecord, receipt: MemorySessionReceipt): Promise<{
    contractSlots: Readonly<Record<string, ContractSlotBindingRecord>>;
    protectedPaths: readonly string[];
    authorize(actor: ActorRecord): Promise<readonly MemoryBindingRequest[]>;
  }>;
}) {
  const { actor } = await options.getActor(options.actorId);
  const receipt = readMemorySessionReceipt(actor.metadata);
  if (!receipt || receipt.resource !== options.service.resource ||
      !/^\/ext\/dreaming-[0-9a-f]{32}\/memory$/.test(receipt.resource)) {
    throw new Error("Actor does not belong to this memory service");
  }
  const plan = await options.resolve(actor, receipt);
  await assertProtectedSocket(options.service.socketDirectory, plan.protectedPaths);
  await restoreMemoryContractSession({ actorId: options.actorId, receipt, spec: options.spec,
    contractSlots: plan.contractSlots, registry: options.service.bindings, protectedPaths: plan.protectedPaths,
    getActor: options.getActor, getGrants: options.getGrants, authorize: plan.authorize, register: options.register });
}
