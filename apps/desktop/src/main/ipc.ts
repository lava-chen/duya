import { parseModelCatalogQuery } from "@duya-ai/client-sdk/models";
import type { desktopPluginServices } from "./memory-service";
import type { CreateSessionInput } from "@duya/plugin/session";
import { desktopModelCatalog, mountPersistedModelProfile } from "@duya/client/host";
import { connectClient } from "@duya-ai/client-sdk";
import { createLocalWorkspaceBinding, DuyaSessionClient } from "@duya/client";
import { createGenericHarnessSession } from "./generic-harness-session";
import { createMarketplaceService } from "@duya/plugin/node";
import type { MarketplacePort, MarketplaceSkillsPort } from "@duya/plugin";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connectOwnedStdioPreflight } from "@duya-ai/client-sdk";
declare const __DUYA_INSTALLED_LPAC_FIXTURE__: boolean;
declare const __DUYA_WINDOWS_SCOPED_OWNER__: boolean;
import {createWindowsScopedHarness} from "./windows-scoped-harness";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent } from "electron";
import { ipc, type KernelEndpoint, type Theme } from "../shared/ipc-contract";
import { installedAppIpc, type OpenOwnedApp } from "./installed-app-ipc";
import type { createKernelHost } from "./kernel-host";
import { packagedHarnessBootstrap } from "./bundled-harnesses";
import type { desktopLocalHarnesses as LocalHarnessManager } from "./local-harnesses";
import type { desktopRemoteMcp } from "./remote-mcp";
import { runDesktopMenuAction } from "./menu-actions";
import { desktopLocalHarnesses as createInstalledAppHarnesses } from "./local-harness";
import { desktopSkills } from "./skills";
import { rendererUrl } from "./window";
import { desktopCodingTitles } from "./coding-titles";
import { desktopCodingArtifactActions } from "./coding-artifact-actions";
import { desktopCodingPermissions } from "./coding-permissions";
import { desktopCodingGit, desktopCodingOpenFolder } from "./coding-session-git";
import { desktopCoordinatorGit } from "./coordinator-thread-git";
import coordinatorManifest from "@duya/agent-coordinator/duya-plugin.json";
import dreamingManifest from "@duya/agent-dreaming/duya-plugin.json";
import notebookManifest from "@duya/agent-notebook/duya-plugin.json";
import liveManifest from "@duya/agent-live/duya-plugin.json";
import codingManifest from "@duya/agent-coding/duya-plugin.json";

export function registerHostIpc(
  current: () => BrowserWindow | undefined,
  kernel: ReturnType<typeof createKernelHost>,
  remote: ReturnType<typeof desktopRemoteMcp>,
  services: ReturnType<typeof desktopPluginServices>,
  localHarnesses?: ReturnType<typeof LocalHarnessManager>,
  openOwnedApp?: OpenOwnedApp,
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
  const fixtureScope=typeof __DUYA_INSTALLED_LPAC_FIXTURE__!=="undefined"&&__DUYA_INSTALLED_LPAC_FIXTURE__&&
    process.env.RUNNER_ENVIRONMENT==="github-hosted"&&process.env.GITHUB_ACTIONS==="true"&&/^[0-9a-f]{64}$/.test(process.env.DUYA_TEST_OWNER_SIGNED_PIN??"");
  const productScope=typeof __DUYA_WINDOWS_SCOPED_OWNER__!=="undefined"&&__DUYA_WINDOWS_SCOPED_OWNER__;
  const scoped=process.platform==="win32"&&app.isPackaged&&!process.env.DUYA_KERNEL_BIN&&!process.env.DUYA_KERNEL_WS_URL&&
    (fixtureScope||productScope)&&process.env.LOCALAPPDATA?createWindowsScopedHarness({current,resources:process.resourcesPath,
      state:fixtureScope?join(dirname(app.getPath("userData")),"windows-scoped-state"):join(process.env.LOCALAPPDATA,"Duya-Scoped-Kernel"),fixture:fixtureScope,
      emit:(actorId,event)=>{const win=current();if(win&&!win.isDestroyed())win.webContents.send(ipc.windowsScopedJournal,actorId,event);}
    }):undefined;
  if(scoped)kernel.registerScopedWindowsStop(scoped.close);
  // Same strict window/frame/origin check as the existing host API.
  // No renderer-side open/start method exists; Main must first bind its
  // verified native process generation. The current product gate never
  // creates such a session for normal Windows startup.
  let nativeOwnerFrame: Electron.WebFrameMain | undefined;
  const nativeOwnerHandle = (channel: string, run: (owner: Electron.WebFrameMain, ...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const win = current(), frame = event.senderFrame;
      if (!win || event.sender !== win.webContents || !frame || frame !== win.webContents.mainFrame || frame.url !== rendererUrl) {
        throw new Error("Native owner IPC is limited to the Duya main frame");
      }
      if (nativeOwnerFrame !== frame) {
        if (nativeOwnerFrame) {kernel.windowsOwner.ownerChanged(nativeOwnerFrame);scoped?.ownerChanged(nativeOwnerFrame);}
        nativeOwnerFrame = frame;
        const watched = event.sender;
        const revoke = () => {
          if (nativeOwnerFrame === frame) {
            kernel.windowsOwner.ownerChanged(frame);
            scoped?.ownerChanged(frame);
            nativeOwnerFrame = undefined;
          }
          watched.removeListener("did-start-navigation", navigation);
          watched.removeListener("destroyed", revoke);
        };
        const navigation = (_event: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => {
          if (isMainFrame && !inPlace) revoke();
        };
        watched.on("did-start-navigation", navigation);
        watched.once("destroyed", revoke);
      }
      return run(frame, ...args);
    });
  };
  nativeOwnerHandle(ipc.ownerExchange, (owner, session, frame) => kernel.windowsOwner.exchange(owner, session, frame));
  nativeOwnerHandle(ipc.ownerClose, (owner, session) => kernel.windowsOwner.close(owner, session));
  if(scoped)nativeOwnerHandle(ipc.windowsScopedCall,(owner,action,...args)=>scoped.invoke(owner,action,args));
  // Compiled out of all normal Main bundles. The native daemon also needs
  // the separate default-off runtime fixture feature. Never a public launch
  // command, user path, model choice or unsupported capability grant.
  if (typeof __DUYA_INSTALLED_LPAC_FIXTURE__ !== "undefined" && __DUYA_INSTALLED_LPAC_FIXTURE__) {
    nativeOwnerHandle("kernel:installedLpacFixture", async owner => {
      if (process.platform !== "win32" || !app.isPackaged || process.env.DUYA_KERNEL_BIN ||
          !/^[0-9a-f]{64}$/.test(process.env.DUYA_TEST_OWNER_SIGNED_PIN ?? "") ||
          !/^[0-9a-f]{64}$/.test(process.env.DUYA_TEST_OWNER_LPAC_DIGEST ?? "") ||
          process.env.RUNNER_ENVIRONMENT !== "github-hosted" || process.env.GITHUB_ACTIONS !== "true") {
        throw new Error("Installed LPAC fixture not authorized");
      }
      const win=current();
      if (!win) throw new Error("No fixture owner");
      const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>[
        "systemroot","windir","temp","tmp","localappdata","appdata","userprofile",
        "homedrive","homepath","programdata","systemdrive",
        "duya_test_owner_signed_pin","duya_test_owner_lpac_bundle","duya_test_owner_lpac_digest",
      ].includes(key.toLowerCase())));
      const data=join(dirname(app.getPath("userData")),`duya-installed-lpac-${randomUUID()}`);
      const child=spawn(join(process.resourcesPath,"bin","duya-kerneld.exe"),
        ["windows-owner-actor-fixture","--data-dir",data],{env,stdio:["pipe","pipe","pipe"],windowsHide:true});
      child.stderr.resume();
      try {
        const client=await connectOwnedStdioPreflight(child);
        if(win.isDestroyed()||win.webContents.mainFrame!==owner||nativeOwnerFrame!==owner){client.close();throw new Error("Fixture owner changed");}
        return await kernel.windowsOwner.bindActorFixture(owner,client,(session,frame)=>{
          if(win.isDestroyed()||win.webContents.mainFrame!==owner)throw new Error("Fixture owner revoked");
          win.webContents.send(ipc.ownerPush,session,frame);
        });
      } catch(error){child.kill();throw error;}
    });
  }
  const ownedApps = installedAppIpc(openOwnedApp ?? (async id => {
    if (!kernel.localAppKernelEpoch()) return null;
    const issue = await harnesses.issueInstalledAppPolicy(id);
    if (!issue) return null;
    const { policy } = issue;
    const { binding } = policy;
    return {
      binding,
      readBinding: policy.readApprovedBinding,
      async close() { await harnesses.revokeInstalledApp(id); },
      adapter: {
        async create() {
          if (!await policy.consumeCreationAdmission()) throw new Error("No App Actor admission remains.");
          return policy.createPinnedActor(binding);
        },
        async disposeUndelivered() { await harnesses.revokeInstalledApp(id); },
        async send(actorId, command, data) {
          if (!policy.commands.includes(command) || !await policy.authorizeActor(actorId, binding)) {
            throw new Error("App command not authorized.");
          }
          await kernel.sendOwnedAppActor(actorId, command, data);
        },
        async poll(actorId, after) {
          if (!await policy.authorizeActor(actorId, binding)) throw new Error("App Actor not authorized.");
          const page = await kernel.pollOwnedAppActor(actorId, after);
          return { next: page.next, events: page.events.filter(event => policy.events.includes(event.name)) };
        },
      },
    };
  }));
  let appOwner: Electron.WebContents | undefined;
  const appHandle = (channel: string, fn: (owner: Electron.WebFrameMain, ...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      const win = current(), frame = event.senderFrame;
      if (!win || event.sender !== win.webContents || !frame || frame !== win.webContents.mainFrame || frame.url !== rendererUrl) {
        throw new Error("Installed Apps are limited to the Duya window");
      }
      if (appOwner !== event.sender) {
        appOwner = event.sender;
        const watched = appOwner;
        const ended = () => { if (appOwner === watched) ownedApps.ownerChanged(undefined); };
        watched.on("did-start-navigation", (_event, _url, inPlace, isMainFrame) => { if (isMainFrame && !inPlace) ended(); });
        watched.once("destroyed", ended);
      }
      return fn(frame, ...args);
    });
  };
  appHandle(ipc.installedAppOpen, (owner, id) => ownedApps.open(owner, id));
  appHandle(ipc.installedAppOp, (owner, action, handle, session, arg, data) =>
    ownedApps.invoke(owner, action, handle, session, arg, data));
  handle(ipc.protectedSession, async input => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid session request.");
    const request = input as CreateSessionInput;
    const secured = await services.createSession(request);
    if (secured) return secured;
    return createGenericHarnessSession(request, {
      resolve: name => localHarnesses?.resolveInstalled(name),
      workspace: cwd => createLocalWorkspaceBinding(cwd, "read_only"),
      async confirm(harness) {
        const endpoint = await kernel.getEndpoint();
        if (endpoint.mode !== "embedded" || !endpoint.localConnectorHost) throw new Error("Local Harness model access requires the verified embedded Kernel.");
        const win = current();
        if (!win) return false;
        const result = await dialog.showMessageBox(win, {
          type: "question", buttons: ["Cancel", "Allow for this session"], defaultId: 0, cancelId: 0,
          message: `Allow ${harness.name} to use the default model?`,
          detail: "This session can send its conversation to your configured model provider.",
        });
        return result.response === 1;
      },
      async spawn(authorized) {
        const endpoint = await kernel.getEndpoint();
        if (endpoint.mode !== "embedded" || !endpoint.localConnectorHost) throw new Error("Local Kernel changed during authorization.");
        const client = await connectClient(kernel.localSocketPath());
        try { return await new DuyaSessionClient(client).createSession(authorized); }
        finally { client.close(); }
      },
    });
  });
  const harnesses = createInstalledAppHarnesses(current, async () => {
    if (process.platform === "win32") throw new Error("Local Harnesses require a supported local Kernel.");
    const endpoint = await kernel.getEndpoint();
    if (!endpoint.localConnectorHost) throw new Error("Connect to a verified local Kernel first.");
    const socketPath = kernel.localSocketPath();
    // Ordinary operations remain available without an owned App channel.
    return { dataDir: kernel.localPluginDataDir(), socketPath, kernelEpoch: kernel.localAppKernelEpoch(), bundledPluginDirs: [],
      reservedPluginIds: [codingManifest.id, coordinatorManifest.id, dreamingManifest.id, notebookManifest.id, liveManifest.id] };
  }, kernel.verifiedAppLauncher);
  handle(ipc.harnessList, () => harnesses.list());
  handle(ipc.harnessInstall, () => harnesses.install());
  handle(ipc.harnessMutate, (action, id) => harnesses.mutate(action, id));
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
    // Only a verified Desktop-owned POSIX Kernel may start this worker. Dev
    // and other local/remote owners keep their existing model service path.
    const endpoint = app.isPackaged && (process.platform === "darwin" || process.platform === "linux")
      ? await kernel.getEndpoint() : undefined;
    const worker = endpoint?.mode === "embedded" && endpoint.localConnectorHost === true
      ? { program: process.execPath, entrypoint: join(process.resourcesPath, "bin", "provider-worker.cjs") }
      : undefined;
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
      await mountPersistedModelProfile(client, dataDir, id, undefined, worker);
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
  const bundledHarnesses = packagedHarnessBootstrap(kernel, {
    packaged: app.isPackaged, resources: process.resourcesPath, executable: process.execPath,
  });
  const endpointWithHarnessReadiness = async (endpoint: KernelEndpoint): Promise<KernelEndpoint> => {
    const ready = await bundledHarnesses.prepare(endpoint);
    return ready ? { ...endpoint, packagedLocalHarnessReady: true } : endpoint;
  };
  handle(ipc.endpoint, async () => {
    const endpoint = await endpointWithHarnessReadiness(await kernel.getEndpoint());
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
    bundledHarnesses.reset();
    try {
      const endpoint = await kernel.restart();
      if (endpoint.localConnectorHost) await localHarnesses?.bootstrap();
      return await endpointWithHarnessReadiness(endpoint);
    } finally { remote.restore(); services.start(); }  });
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
    installedAppControl: kernel.verifiedAppLauncher && app.isPackaged && process.platform === "linux" &&
      process.env.DUYA_INTERNAL_LINUX_APP_CONTROL === "1" ? true as const : undefined,
    localHarnessDev: !app.isPackaged && process.env.DUYA_DEV_LOCAL_HARNESSES === "1" && !process.env.DUYA_KERNEL_WS_URL,
    windowsScopedHarnessSupport: scoped?true as const:undefined,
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
