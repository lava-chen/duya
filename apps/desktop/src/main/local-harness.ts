import { PROTOCOL_VERSION } from "@duya-ai/protocol";
import { dialog, type BrowserWindow } from "electron";
import { createInstalledAppAdmission, inspectLocalHarness, listManagedLocalHarnesses, mutateLocalHarness, type LocalHarnessServiceOptions, type VerifiedInstalledAppLauncher } from "@duya/client/host";
import { inspectLocalHarnessArtifact } from "@duya/plugin/node";
import { checkHarnessCompatibility } from "./local-harness-registration";

export function desktopLocalHarnesses(
  owner: () => BrowserWindow | undefined,
  localHost: () => Promise<LocalHarnessServiceOptions>,
  verifiedAppLauncher?: VerifiedInstalledAppLauncher,
  activeActorNames?: (scope: LocalHarnessServiceOptions, harnessName: string) => Promise<string[]>,
) {
  const appAdmission = createInstalledAppAdmission(localHost, verifiedAppLauncher);
  let pending = false;
  const idPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
  const label = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 120);
  async function exclusive<T>(task: () => Promise<T>): Promise<T> {
    if (pending) throw new Error("Another local Harness operation is pending.");
    pending = true;
    try { return await task(); }
    finally { pending = false; }
  }
  const currentOwner = () => {
    const window = owner();
    if (!window || window.isDestroyed()) throw new Error("A live Duya window is required.");
    return window;
  };
  return {
    // Main-to-main seam only; intentionally not exposed through Electron IPC.
    issueInstalledAppPolicy: appAdmission.issue,
    revokeInstalledApp: appAdmission.revoke,
    list: async () => listManagedLocalHarnesses(await localHost()),
    install: () => exclusive(async () => {
      const initial = await localHost();
      const window = currentOwner();
      const picked = await dialog.showOpenDialog(window, { title: "Select a built Harness artifact", properties: ["openDirectory"] });
      if (picked.canceled || picked.filePaths.length !== 1) return null;
      const directory = picked.filePaths[0]!;
      const preview = inspectLocalHarness(directory);
      if (!idPattern.test(preview.id)) throw new Error("Unsupported local Harness ID.");
      const { manifest } = inspectLocalHarnessArtifact(directory);
      const compatibility = checkHarnessCompatibility(manifest, directory,
        { trusted: [`${preview.id}@${preview.integrity}`] }, PROTOCOL_VERSION);
      if (!compatibility.ok) throw new Error(compatibility.reason);
      const confirm = await dialog.showMessageBox(window, {
        type: "warning",
        title: "Trust local Harness?",
        message: `Install and enable ${label(preview.name)} (${label(preview.id)})?`,
        detail: [
          `Version: ${label(preview.version)}\nProtocol: ${label(preview.protocol)}\nDigest: ${preview.integrity}`,
          preview.minKernelProtocolVersion ? `Requires Kernel protocol: ${label(preview.minKernelProtocolVersion)}` : "",
          `Models: ${preview.models.map(label).join(", ").slice(0, 1000) || "none"}\nResources: ${preview.resources.map(label).join(", ").slice(0, 1000) || "none"}`,
          `App commands: ${preview.appCommands.map(label).join(", ").slice(0, 1200) || "none"}\nApp events: ${preview.appEvents.map(label).join(", ").slice(0, 1200) || "none"}`,
          "This package contains executable Node code. Grant trust only to a publisher you trust. Installation does not start it, and this trust is not a security sandbox.",
        ].join("\n\n"),
        buttons: ["Cancel", "Trust and install"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (confirm.response !== 1) return null;
      if (currentOwner() !== window) throw new Error("The Duya window changed during trust confirmation.");
      const scope = await localHost();
      if (scope.dataDir !== initial.dataDir || scope.socketPath !== initial.socketPath || (verifiedAppLauncher && scope.kernelEpoch !== initial.kernelEpoch)) {
        throw new Error("The local Harness target changed during trust confirmation.");
      }
      const receipt = await mutateLocalHarness({ ...scope, mutationPolicy: "fresh-only" },
        { kind: "install", directory, approvedIntegrity: preview.integrity });
      if (verifiedAppLauncher && preview.appCommands.length) {
        try { appAdmission.recordNativeApproval(scope, preview.id, preview.integrity); }
        catch {
          return { ...receipt, runtimeWarning: "The App view or Kernel binding is not eligible for an App session." };
        }
      }
      return receipt;
    }),
    mutate: (action: unknown, id: unknown) => exclusive(async () => {
      if ((action !== "enable" && action !== "disable" && action !== "uninstall") ||
          typeof id !== "string" || !idPattern.test(id)) throw new Error("Invalid local Harness preference operation.");
      const scope = await localHost();
      const item = listManagedLocalHarnesses(scope).find(entry => entry.id === id);
      if (!item) throw new Error("Only managed local Harnesses can be changed here.");
      if (action === "uninstall") {
        const active = activeActorNames ? await activeActorNames(scope, item.harnessName) : [];
        if (active.length) {
          throw new Error(`Cannot uninstall ${id}: ${active.length} active session(s) still use ${item.harnessName}.`);
        }
        const result = await mutateLocalHarness(scope, { kind: "uninstall", id });
        await appAdmission.revoke(id);
        return result;
      }
      const result = await mutateLocalHarness({ ...scope, mutationPolicy: "fresh-only" }, { kind: action, id });
      if (action === "disable") {
        try {
          if (await appAdmission.revoke(id)) {
            return { ...result, message: `Disabled ${id}; App authority revoked and Actor stop requested.`,
              runtimeWarning: "The Kernel has not independently confirmed OS process exit." };
          }
        }
        catch {
          return { ...result, runtimeWarning: "Disabled locally, but the Kernel did not acknowledge App Actor revocation." };
        }
      }
      return result;
    }),
  };
}
