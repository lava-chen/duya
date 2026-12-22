import { parseModelCatalogQuery } from "@duya-ai/client-sdk/models";
import type { desktopPluginServices } from "./memory-service";
import type { CreateSessionInput } from "@duya/plugin/session";
import { desktopModelCatalog, mountPersistedModelProfile } from "@duya/client/host";
import { connectClient } from "@duya-ai/client-sdk";
import { createMarketplaceService } from "@duya/plugin/node";
import type { MarketplacePort, MarketplaceSkillsPort } from "@duya/plugin";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent } from "electron";
import { ipc, type Theme } from "../shared/ipc-contract";
import type { createKernelHost } from "./kernel-host";
import type { desktopLocalHarnesses } from "./local-harnesses";
import type { desktopRemoteMcp } from "./remote-mcp";
import { runDesktopMenuAction } from "./menu-actions";
import { desktopSkills } from "./skills";
import { rendererUrl } from "./window";
import { desktopCodingTitles } from "./coding-titles";
import { desktopCodingArtifactActions } from "./coding-artifact-actions";
import { desktopCodingPermissions } from "./coding-permissions";
import { desktopCodingGit, desktopCodingOpenFolder } from "./coding-session-git";
import { desktopCoordinatorGit } from "./coordinator-thread-git";
import coordinatorManifest from "@duya/agent-coordinator/duya-plugin.json";
import codingManifest from "@duya/agent-coding/duya-plugin.json";

export function registerHostIpc(
  current: () => BrowserWindow | undefined,
  kernel: ReturnType<typeof createKernelHost>,
  remote: ReturnType<typeof desktopRemoteMcp>,
  services: ReturnType<typeof desktopPluginServices>,
  localHarnesses?: ReturnType<typeof desktopLocalHarnesses>,
): void {
  const handle = (channel: string, run: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const win = current();
      if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== rendererUrl) {
        throw new Error("Host functions are limited to the Duya window");
      }
      return run(...args);
    });
  };
  handle(ipc.protectedSession, input => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid session request.");
    return services.createSession(input as CreateSessionInput);
  });
  let marketplace: (MarketplacePort & MarketplaceSkillsPort) | undefined;
  const localMarketplace = () => {
    const dataDir = kernel.localPluginDataDir();
    return marketplace ??= createMarketplaceService({ dataDir });
  };
  const skills = () => desktopSkills(kernel.localPluginDataDir());
  handle(ipc.marketplaceSkillMounts, () => skills().mounts());
  const skillId = (id: unknown) => {
    if (typeof id !== "string" || id.length > 256) throw new Error("Invalid skill ID");
    return id;
  };
  handle(ipc.skillsList, () => skills().list());
  handle(ipc.skillsRead, async id => (await skills().resolve(skillId(id))).markdown);
  handle(ipc.skillsOpen, async (id, reveal) => {
    const { path } = await skills().resolve(skillId(id));
    if (reveal === true) { shell.showItemInFolder(path); return; }
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  });
  handle(ipc.skillsUninstallPersonal, async id => {
    const target = skillId(id);
    if (!target.startsWith("personal/")) throw new Error("Only user-owned skills can be removed individually");
    const { path } = await skills().resolve(target);
    await shell.trashItem(dirname(path));
  });
  handle(ipc.skillsSetEnabled, (id, enabled) => {
    if (typeof enabled !== "boolean") throw new Error("Invalid skill preference");
    return skills().setEnabled(skillId(id), enabled);
  });
  let catalog: ReturnType<typeof desktopModelCatalog> | undefined;
  const localCatalog = () => catalog ??= desktopModelCatalog(kernel.localPluginDataDir());
  // Cache mounted session model profiles per Kernel socket & config/provider stamps to skip redundant UDS registrations.
  const mountedProfiles = new Map<string, {
    socketPath: string;
    socketIno: string;
    modelsMtimeMs: number;
    modelsSize: number;
    providerMtimeMs: number;
    providerSize: number;
    providerSocketIno: string;
  }>();
  const fileStamp = (filePath: string) => {
    try {
      const stat = lstatSync(filePath);
      return { mtimeMs: stat.mtimeMs, size: stat.size, ino: String(stat.ino) };
    } catch {
      return { mtimeMs: -1, size: -1, ino: "" };
    }
  };
  const codingTitles = desktopCodingTitles({
    dataDir: kernel.localPluginDataDir, socket: kernel.localSocketPath,
    protocol: codingManifest.agent.protocol.id, catalog: localCatalog,
  });
  const codingPermissions = desktopCodingPermissions(kernel.localPluginDataDir);
  const codingGit = desktopCodingGit(kernel.getEndpoint, codingManifest.agent.protocol.id, kernel.localPluginDataDir);
  const codingOpenFolder = desktopCodingOpenFolder(kernel.getEndpoint, codingManifest.agent.protocol.id, kernel.localPluginDataDir, path => shell.openPath(path));
  const codingArtifact = desktopCodingArtifactActions(kernel.getEndpoint, codingManifest.agent.protocol.id, kernel.localPluginDataDir,
    path => shell.openPath(path), path => shell.showItemInFolder(path));
  const coordinatorGit = desktopCoordinatorGit(kernel.getEndpoint, coordinatorManifest.agent.protocol.id);
  handle(ipc.pluginService, (id, operation, payload) => {
    if (id === coordinatorManifest.id && operation === "coordinator-thread-git") return coordinatorGit(payload);
    if (id === codingManifest.id && typeof operation === "string") {
      if (operation.startsWith("coding-title-")) return codingTitles(operation, payload);
      if (operation.startsWith("coding-permissions-")) return codingPermissions(operation, payload);
      if (operation === "coding-session-git") return codingGit(payload);
      if (operation === "coding-artifact-local-action") return codingArtifact(payload);
      if (operation === "coding-session-open-folder") return codingOpenFolder(payload);
    }
    return services.operation(id, operation, payload);
  });
  handle(ipc.modelCatalog, force => localCatalog().list(force === true));
  handle(ipc.modelCapabilities, query => localCatalog().listCapabilities(parseModelCatalogQuery(query)));
  handle(ipc.modelEnabled, (key, enabled) => {
    if (typeof key !== "string" || typeof enabled !== "boolean") throw new Error("Invalid model preference");
    mountedProfiles.clear();
    return localCatalog().setEnabled(key, enabled);
  });
  handle(ipc.modelActivate, async (id) => {
    if (typeof id !== "string" || !/^[\w.-]{1,80}$/u.test(id) || id === "default") throw new Error("Invalid session model profile");
    const dataDir = kernel.localPluginDataDir();
    const socketPath = kernel.localSocketPath();
    const modelsStamp = fileStamp(join(dataDir, "models.json"));
    const providerStamp = fileStamp(join(dataDir, "model-provider.json"));
    const providerSocketStamp = fileStamp(join(dataDir, "model-provider.sock"));
    const socketStamp = fileStamp(socketPath);
    const cached = mountedProfiles.get(id);
    if (
      cached &&
      cached.socketPath === socketPath &&
      cached.socketIno === socketStamp.ino &&
      socketStamp.ino !== "" &&
      cached.modelsMtimeMs === modelsStamp.mtimeMs &&
      cached.modelsSize === modelsStamp.size &&
      cached.providerMtimeMs === providerStamp.mtimeMs &&
      cached.providerSize === providerStamp.size &&
      cached.providerSocketIno === providerSocketStamp.ino &&
      providerSocketStamp.ino !== ""
    ) {
      return;
    }
    const client = await connectClient(socketPath);
    try {
      await mountPersistedModelProfile(client, dataDir, id);
      mountedProfiles.set(id, {
        socketPath,
        socketIno: socketStamp.ino,
        modelsMtimeMs: modelsStamp.mtimeMs,
        modelsSize: modelsStamp.size,
        providerMtimeMs: providerStamp.mtimeMs,
        providerSize: providerStamp.size,
        providerSocketIno: providerSocketStamp.ino,
      });
    } finally { client.close(); }
  });
  handle(ipc.marketplaceList, () => localMarketplace().list());
  handle(ipc.marketplaceListSkills, (id, version, offset) => {
    if (typeof id !== "string" || typeof version !== "string") throw new Error("Invalid marketplace selection");
    if (offset !== undefined && typeof offset !== "number") throw new Error("Invalid skill offset");
    return localMarketplace().listSkills(id, version, offset);
  });
  handle(ipc.marketplaceReadSkill, (id, version, skill) => {
    if (typeof id !== "string" || typeof version !== "string" || typeof skill !== "string") throw new Error("Invalid marketplace selection");
    return localMarketplace().readSkill(id, version, skill);
  });
  handle(ipc.marketplaceInstall, (id, version) => {
    if (typeof id !== "string" || typeof version !== "string") throw new Error("Invalid marketplace selection");
    return localMarketplace().install(id, version);
  });
  const requireLocalHarnesses = () => {
    if (!localHarnesses) throw new Error("Local Harness management is unavailable.");
    return localHarnesses;
  };
  const harnessSourceDir = (value: unknown) => {
    if (typeof value !== "string" || value.length === 0 || value.length > 4096) throw new Error("Invalid Harness directory.");
    return value;
  };
  const harnessId = (value: unknown) => {
    if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid Harness ID.");
    return value;
  };
  handle(ipc.harnessesInspect, sourceDir => requireLocalHarnesses().inspect(harnessSourceDir(sourceDir)));
  handle(ipc.harnessesInstall, sourceDir => requireLocalHarnesses().install(harnessSourceDir(sourceDir)));
  handle(ipc.harnessesUninstall, id => requireLocalHarnesses().uninstall(harnessId(id)));
  handle(ipc.harnessesSetEnabled, (id, enabled) => {
    if (typeof enabled !== "boolean") throw new Error("Invalid Harness preference.");
    return requireLocalHarnesses().setEnabled(harnessId(id), enabled);
  });
  handle(ipc.harnessesSync, () => requireLocalHarnesses().sync());
  handle(ipc.remoteMcpList, preset => remote.list(typeof preset === "string" ? preset : undefined));
  handle(ipc.remoteMcpConnect, (value) => {
    const input = value as Record<string, unknown> | null;
    if (!input || typeof input.preset !== "string" || typeof input.label !== "string" ||
      (input.token !== undefined && typeof input.token !== "string")) throw new Error("Invalid MCP connection.");
    return remote.connect({ preset: input.preset, label: input.label, token: input.token });
  });
  const connectionId = (value: unknown) => {
    if (typeof value !== "string" || !/^duya-connection-[a-f0-9]{24}$/u.test(value)) throw new Error("Invalid connection ID.");
    return value;
  };
  handle(ipc.remoteMcpReconnect, (id, token) => {
    if (token !== undefined && typeof token !== "string") throw new Error("Invalid replacement token.");
    return remote.reconnect(connectionId(id), token);
  });
  handle(ipc.remoteMcpSetWriteMode, (id, mode) => {
    if (mode !== "read-only" && mode !== "read-write") throw new Error("Invalid MCP account write mode.");
    return remote.setWriteMode!(connectionId(id), mode);
  });
  handle(ipc.remoteMcpDisconnect, id => remote.disconnect(connectionId(id)));
  handle(ipc.endpoint, async () => {
    const endpoint = await kernel.getEndpoint();
    if (endpoint.localConnectorHost) {
      remote.restore();
      await localHarnesses?.bootstrap();
    }
    return endpoint;
  });
  handle(ipc.restart, async () => {
    mountedProfiles.clear();
    localHarnesses?.reset();
    await services.stop();
    await remote.shutdown();
    try {
      const endpoint = await kernel.restart();
      remote.restore();
      services.start();
      if (endpoint.localConnectorHost) await localHarnesses?.bootstrap();
      return endpoint;
    } catch (error) {
      remote.restore();
      services.start();
      throw error;
    }
  });
  handle(ipc.pickDirectory, async () => {
    const owner = current();
    if (!owner) return null;
    const selected = await dialog.showOpenDialog(owner, { properties: ["openDirectory"] });
    return selected.canceled ? null : selected.filePaths[0] ?? null;
  });
  handle(ipc.openExternal, async (value) => {
    if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid URL");
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Only HTTP(S) links can be opened");
    await shell.openExternal(url.href);
  });
  handle(ipc.meta, () => ({ version: app.getVersion(), platform: process.platform, isDev: !app.isPackaged,
    localHarnessDev: !app.isPackaged && process.env.DUYA_DEV_LOCAL_HARNESSES === "1" && !process.env.DUYA_KERNEL_WS_URL,
    localHarnessSupport: !process.env.DUYA_KERNEL_WS_URL,
    localMarketplace: !process.env.DUYA_KERNEL_WS_URL }));
  handle(ipc.menuAction, (action) => {
    const owner = current();
    if (owner) return runDesktopMenuAction(owner, action);
  });
  handle(ipc.theme, (value) => {
    if (!["system", "light", "dark"].includes(String(value))) throw new Error("Invalid theme");
    nativeTheme.themeSource = value as Theme;
  });
}
