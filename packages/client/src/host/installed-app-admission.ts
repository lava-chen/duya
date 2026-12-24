import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { AppArtifactBinding } from "@duya-ai/client-sdk/app";
import { PluginAppContributionSchema, parsePluginUserConfig } from "@duya/plugin";
import { inspectLocalHarnessArtifact, localHarnessDirectoryName, readInstalledAppPreferences } from "@duya/plugin/node";
import type { AppSessionPolicy } from "../browser-host/sandbox/app-session-adapter.js";
import type { LocalHarnessServiceOptions } from "./local-harness.js";

const APP_MAX_BYTES = 4 * 1024 * 1024;
const APP_MAX_HTML_BYTES = 256 * 1024;
const MAX_RECEIPTS = 32;
const ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function relativeEntry(value: string, extension: RegExp): string {
  const withoutDot = value.startsWith("./") ? value.slice(2) : value;
  const parts = withoutDot.split("/");
  if (!parts.length || parts.length > 8 || parts.some(part => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,100}$/.test(part)) ||
      !extension.test(parts.at(-1)!)) throw new Error("Unsupported App entry.");
  return withoutDot;
}

type LocalAppScope = Readonly<{ dataDir: string; socketPath: string; kernelEpoch: string }>;
function scopeOf(scope: LocalHarnessServiceOptions): LocalAppScope {
  if (!path.isAbsolute(scope.dataDir) || !scope.socketPath || !path.isAbsolute(scope.socketPath) || !scope.kernelEpoch) {
    throw new Error("No verified local Kernel epoch.");
  }
  return { dataDir: path.resolve(scope.dataDir), socketPath: scope.socketPath, kernelEpoch: scope.kernelEpoch };
}
const sameScope = (a: LocalAppScope, b: LocalAppScope) =>
  a.dataDir === b.dataDir && a.socketPath === b.socketPath && a.kernelEpoch === b.kernelEpoch;
const equalBinding = (a: AppArtifactBinding, b: AppArtifactBinding) =>
  a.pluginId === b.pluginId && a.version === b.version &&
  a.artifactIntegrity === b.artifactIntegrity && a.htmlSha256 === b.htmlSha256;

/** Native-confirmed, process-local handoff metadata, not a portable credential. */
export type NativeAppApprovalRecord = Readonly<{
  protocol: "duya.native-app-approval/v1";
  generation: string;
  profile: "local-zero-authority/v1";
  scope: LocalAppScope;
  binding: AppArtifactBinding;
  harnessEntrySha256: string;
}>;

export interface VerifiedInstalledAppSource {
  readonly approval: NativeAppApprovalRecord;
  readonly scope: LocalAppScope;
  readonly binding: AppArtifactBinding;
  /** Host-only inputs; never send paths, credential handles or endpoints to the iframe. */
  readonly directory: string;
  readonly harnessEntry: string;
  readonly harnessEntrySha256: string;
}

/**
 * Main must provide a real Kernel backend implementing atomic pin/admit/spawn,
 * every-wake byte revalidation and Actor lineage checks. When wired to a
 * real channel, that Kernel must enforce the binding atomically with each
 * channel operation; a separate check followed by an unrestricted send/poll
 * is not a production authorization. Local revocation stops this policy
 * from delivering operations; it does not stop previously delivered Actors,
 * grant resume after restart, or establish durable lineage. A mutable named
 * template or a plain Node process cannot implement this capability.
 */
export interface VerifiedInstalledAppLauncher {
  canLaunch(source: VerifiedInstalledAppSource): Promise<boolean>;
  createPinnedActor(source: VerifiedInstalledAppSource): Promise<string>;
  authorizeActor(actorId: string, source: VerifiedInstalledAppSource): Promise<boolean>;
  disposeUndelivered(actorId: string, source: VerifiedInstalledAppSource): Promise<void>;
  /** Acknowledges committed revocation and requested termination, not OS exit. */
  revokeOwnedActor(actorId: string, source: VerifiedInstalledAppSource): Promise<void>;
}

interface Artifact {
  readonly source: Omit<VerifiedInstalledAppSource, "approval">;
  readonly html: string;
  readonly commands: readonly string[];
  readonly events: readonly string[];
}

function inspectInstalledApp(scope: LocalAppScope, id: string, approved: string): Artifact {
  if (!ID.test(id) || !/^sha256-[a-f0-9]{64}$/.test(approved)) throw new Error("Invalid approval identity.");
  const directory = path.join(scope.dataDir, "plugins", localHarnessDirectoryName(id));
  const shape = { relativePath: "", maxBytes: APP_MAX_BYTES, maxEntries: 256, maxCaptureBytes: APP_MAX_HTML_BYTES };
  const first = inspectLocalHarnessArtifact(directory, shape);
  const ui = first.manifest.contributes?.ui, app = PluginAppContributionSchema.safeParse(first.manifest.contributes?.app).data;
  const agent = first.manifest.agent;
  if (first.manifest.id !== id || first.integrity !== approved || !ui || !app || !agent ||
      ui.trustTier !== "sandbox-iframe" || !ui.targets.includes("desktop") ||
      ui.scopes?.length !== 1 || ui.scopes[0] !== "session:own" || ui.assets?.length ||
      agent.trustTier !== "in-process-trusted" || agent.entrypoint.program !== "node" ||
      agent.entrypoint.args.length !== 1 || agent.entrypoint.optionalArgs || agent.requires?.models?.length ||
      agent.requires?.resources?.length || agent.client || agent.usesLocalSkills ||
      first.manifest.contracts || first.manifest.dependencies?.length || first.manifest.optionalDependencies?.length ||
      first.manifest.contributes?.providers?.length || first.manifest.contributes?.workerHarnesses?.length) {
    throw new Error("Installed artifact is outside the bounded App v1 profile.");
  }
  const harnessEntry = relativeEntry(agent.entrypoint.args[0]!, /\.mjs$/);
  const viewEntry = relativeEntry(ui.entry, /\.html$/);
  const staged = inspectLocalHarnessArtifact(directory, { ...shape, relativePath: harnessEntry });
  if (staged.integrity !== approved || !staged.capturedBytes?.length) throw new Error("Approved App entry mismatch.");
  const view = inspectLocalHarnessArtifact(directory, { ...shape, relativePath: viewEntry });
  if (view.integrity !== approved || !view.capturedBytes?.length) throw new Error("Approved App view mismatch.");
  const html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(view.capturedBytes);
  if (!Buffer.from(html, "utf8").equals(view.capturedBytes)) throw new Error("Unsupported App HTML bytes.");
  const prefs = parsePluginUserConfig(readInstalledAppPreferences(scope.dataDir));
  if (!prefs.trusted?.includes(view.approval) || prefs.disabled?.includes(id) ||
      (prefs.enabled?.length && !prefs.enabled.includes(id))) {
    throw new Error("App artifact approval no longer active.");
  }
  const binding: AppArtifactBinding = Object.freeze({
    pluginId: id, version: view.manifest.version, artifactIntegrity: `sha256-${approved.slice(7)}`,
    htmlSha256: createHash("sha256").update(view.capturedBytes).digest("hex"),
  });
  return {
    source: Object.freeze({ scope: Object.freeze(scope), directory, harnessEntry,
      harnessEntrySha256: createHash("sha256").update(staged.capturedBytes).digest("hex"), binding }),
    html, commands: Object.freeze([...app.commands]), events: Object.freeze([...app.events]),
  };
}

interface ReceiptState {
  readonly approval: NativeAppApprovalRecord;
  issued: boolean;
  admission: "fresh" | "spent" | "entered";
  revoked: boolean;
  active?: { actorId: string; source: VerifiedInstalledAppSource };
  stopping?: Promise<void>;
}

/**
 * Disposable, main-owned receipts for this application lifetime. Reopening
 * a frame cannot refill admission. Persisted CLI approvals alone don't grant
 * App privileges. No configured real backend means nothing can be issued.
 */
export function createInstalledAppAdmission(
  readLocalHost: () => Promise<LocalHarnessServiceOptions>,
  launcher?: VerifiedInstalledAppLauncher,
) {
  const receipts = new Map<string, ReceiptState>();

  function recordNativeApproval(scope: LocalHarnessServiceOptions, id: string, digest: string) {
    if (!launcher) return;
    const owner = scopeOf(scope);
    const prior = receipts.get(id);
    if (prior) {
      if (prior.approval.binding.artifactIntegrity !== digest || !sameScope(prior.approval.scope, owner)) prior.revoked = true;
      return; // no refill and no resurrection in the current lifetime
    }
    if (receipts.size >= MAX_RECEIPTS) throw new Error("Local App receipt limit reached.");
    const { source } = inspectInstalledApp(owner, id, digest);
    const approval: NativeAppApprovalRecord = Object.freeze({
      protocol: "duya.native-app-approval/v1",
      generation: randomUUID(),
      profile: "local-zero-authority/v1",
      scope: source.scope,
      binding: source.binding,
      harnessEntrySha256: source.harnessEntrySha256,
    });
    receipts.set(id, { approval, issued: false, admission: "fresh", revoked: false });
  }

  async function revoke(id: string): Promise<boolean> {
    const receipt = receipts.get(id);
    if (!receipt) return false;
    receipt.revoked = true;
    const active = receipt.active;
    if (!launcher || !active) return false;
    if (!receipt.stopping) {
      receipt.stopping = launcher.revokeOwnedActor(active.actorId, active.source)
        .then(() => { receipt.active = undefined; })
        .finally(() => { receipt.stopping = undefined; });
    }
    await receipt.stopping;
    return true;
  }

  async function issue(id: string): Promise<{ html: string; policy: AppSessionPolicy } | null> {
    const backend = launcher;
    const receipt = receipts.get(id);
    if (!backend || !receipt || receipt.issued || receipt.revoked) return null;
    // Claim once before asynchronous revalidation. A racing issuer cannot
    // mint another policy even if the first one fails or the frame reloads.
    receipt.issued = true;
    const current = async (): Promise<(Artifact & { source: VerifiedInstalledAppSource }) | null> => {
      if (receipt.revoked) return null;
      try {
        const observed = scopeOf(await readLocalHost());
        const { approval } = receipt;
        if (receipt.revoked || !sameScope(observed, approval.scope)) throw new Error("Kernel epoch changed.");
        const artifact = inspectInstalledApp(observed, id, approval.binding.artifactIntegrity);
        if (!equalBinding(artifact.source.binding, approval.binding) ||
            artifact.source.harnessEntrySha256 !== approval.harnessEntrySha256) {
          throw new Error("Native App approval no longer matches installed bytes.");
        }
        return { ...artifact, source: Object.freeze({ ...artifact.source, approval }) };
      } catch {
        receipt.revoked = true;
        return null;
      }
    };
    const approved = await current();
    if (!approved || !await backend.canLaunch(approved.source) || receipt.revoked) return null;
    const original = approved.source.binding;
    const accepted = async (expected: AppArtifactBinding) => {
      if (!equalBinding(expected, original)) return null;
      const observed = await current();
      if (!observed || !equalBinding(observed.source.binding, original)) {
        receipt.revoked = true;
        return null;
      }
      return observed;
    };
    let ownedActor: string | undefined;
    return {
      html: approved.html,
      policy: Object.freeze({
        binding: original,
        commands: approved.commands,
        events: approved.events,
        async readApprovedBinding() { return (await accepted(original))?.source.binding ?? null; },
        async consumeCreationAdmission() {
          if (receipt.revoked || receipt.admission !== "fresh") return false;
          receipt.admission = "spent";
          return true;
        },
        async createPinnedActor(expected: AppArtifactBinding) {
          if (receipt.admission !== "spent") throw new Error("No App Actor admission remains.");
          receipt.admission = "entered";
          const artifact = await accepted(expected);
          if (!artifact || !await backend.canLaunch(artifact.source) || !await accepted(expected)) {
            throw new Error("App Actor admission no longer valid.");
          }
          const actor = await backend.createPinnedActor(artifact.source);
          try {
            if (!await accepted(expected) || !await backend.authorizeActor(actor, artifact.source) || !await accepted(expected)) {
              throw new Error("App Actor binding did not survive admission.");
            }
          } catch (error) {
            // The backend has returned an exact newly owned Actor identifier.
            // It is now responsible for scoped cleanup on failed delivery.
            try { await backend.disposeUndelivered(actor, artifact.source); }
            catch (cleanupError) { throw new AggregateError([error, cleanupError], "App Actor admission cleanup failed."); }
            throw error;
          }
          receipt.active = { actorId: actor, source: artifact.source };
          ownedActor = actor;
          return actor;
        },
        async authorizeActor(actorId: string, expected: AppArtifactBinding) {
          if (actorId !== ownedActor) return false;
          const artifact = await accepted(expected);
          return Boolean(artifact && await backend.authorizeActor(actorId, artifact.source) && await accepted(expected));
        },
      }),
    };
  }

  return { issue, recordNativeApproval, revoke };
}
