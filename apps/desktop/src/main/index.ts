import { app, BrowserWindow, ipcMain, protocol, session } from 'electron';
// Force synchronous evaluation of bootstrap module's top-level statements
// (`yd = !e1.app.isPackaged`, `xj = process.env.DUYA_TEST === '1'`, etc.) BEFORE
// any other module's lazy factory runs. Without this, esbuild's `ye(() => {...})`
// wrappers defer bootstrap.ts's `require('electron').app` until first export access;
// modules that invoke their own factories before reaching `bj()` for bootstrap
// would dereference bootstrap's `yd` — crashing with
// `Cannot read properties of undefined (reading 'isPackaged')`.
// Use CJS `require` so esbuild emits a synchronous `require(...)` call at the
// top of the bundle instead of a lazy ESM import. bootstrap's top level is
// idempotent (const assignments only).
// eslint-disable-next-line @typescript-eslint/no-var-requires
void require('./core/bootstrap');
import { randomUUID } from 'crypto';
import { platform as getPlatform, tmpdir, homedir } from 'os';
import * as path from 'path';
import * as fs from 'fs';

import { registerDbHandlers, registerSidebarSectionsHandlers, registerMailboxHandlers, registerMemoryListHandlers, registerMemorySystemLogHandlers, registerMemoryRagRebuildHandler, registerMemoryWakeupHandlers, registerBotChannelHandlers, registerGroupHandlers, registerBotHandlers, registerPanelWindowHandlers } from './ipc/index';
import { initDatabaseFromBoot, getDatabase, getSqliteCtor, closeDatabase } from './db/connection';
import { initCoreDatabase, closeCoreDatabase } from './db/core-connection';
import { registerAgentHandlers } from './agents/agent-communicator';
import { registerProviderIpcHandlers } from './services/providers/provider-ipc-handlers';
import { getProviderStore } from './services/providers/provider-store-electron';
import { registerNetHandlers } from './ipc/net-handlers';
import { registerDuyaLinkHandlers } from './ipc/duya-link-handlers';
import { getDesktopGatewayService, stopGatewayProcess, registerGatewayIpcHandlers, forwardToGateway, isGatewaySession } from './gateway/index';
import { resolveDatabasePath, updateDatabasePath } from './config/index';
import { getConfigStore } from './config/store-instance';
import { migrateConfig, migrateCronJobsToFile } from './config/migrate';
import { resolveConfigRoot, resolveConfigTomlPath } from './config/compass';
import { defaultCronFilePath } from './automation/cron-file';
import { initChannelManager, getChannelManager } from './messaging/index';
import { subscribeMcpConfigHotReload } from './services/mcp-config';
import { sweepUnreferencedSnapshots } from './services/snapshot-gc';
import { resolveRolloutRoot } from './config/boot-config';
import { initLowPower } from './services/low-power';
import { initSessionManager, getSessionManager } from './agents/session-manager';
import { RecapService } from './services/recap/recap-service';
import { registerRecapHandlers } from './ipc/recap-handlers';
import { registerTurnSuggestionHandlers } from './ipc/turn-suggestion-handlers';
import { initAgentProcessPool, getAgentProcessPool, AgentProcessPool } from './agents/process-pool/agent-process-pool';
// Plan 587 C6.1. This process registry is Electron-independent and can be
// imported before database composition. Host Control Plane services are loaded
// below after the Desktop repository and worker registry are ready.
import { liveSpawnedWorkerPids } from './control-plane/spawned-workers';
import { attachBrowserDownloadHandler } from './services/browser/cookie-writer';
import { getAutomationScheduler, initAutomationScheduler } from './automation/Scheduler';
import { initRoutineListenerHub } from './automation/listener-hub';
import { initLogger, getLogger, LogComponent } from './logging/index';
import { initUpdater, checkForUpdates, downloadUpdate, installUpdate, getUpdaterState, cleanupUpdater } from './services/updater';
import { scanSkillFile, type SkillFinding, type SkillScanResult } from '@duya/agent-core/skills/skill-scanner';

// IPC handlers (extracted from main.ts)
import { registerSystemHandlers } from './ipc/system-handlers';
import { registerIdeHandlers } from './ipc/ide-handlers';
import { registerSettingsHandlers } from './ipc/settings-handlers';
import { registerSkillsHandlers } from './ipc/skills-handlers';
import { registerFilesHandlers } from './ipc/files-handlers';
import { registerLoggerHandlers } from './ipc/logger-handlers';
import { ensureOfficialMarketplace, syncAllMarketplaces } from './plugins/marketplace/manager';
import { syncBuiltinPlugins } from './plugins/catalog';
import { applyBuiltinPluginDefaults } from './plugins/builtin-install';
import { registerUpdaterHandlers } from './ipc/updater-handlers';
import { registerAgentServerHandlers } from './ipc/agent-server-handlers';
import { registerPluginHandlers } from './ipc/plugin-handlers';
import { registerDiagnosticsHandlers } from './ipc/diagnostics-handlers';
import { registerAgentsMdHandlers } from './ipc/agents-md-handlers';
import { registerPluginAppHostHandlers } from './plugins/plugin-app-host';
import { reconcilePluginAppDeclarations } from './services/app-connections/declarative/reconcile';
import { getAppConnectionService } from './services/app-connections/app-connection-service';
import { registerAppConnectionHandlers } from './ipc/app-connection-handlers';
import { registerTerminalHandlers } from './ipc/terminal-handlers';
import { registerBrowserCookieHandlers } from './ipc/browser-cookie-handlers';
import { registerProjectEntityHandlers } from './ipc/project-entity-handlers';
import { registerProjectWorkspaceHandlers } from './ipc/project-workspace-handlers';
import { registerGitHandlers } from './ipc/git-handlers';
import { registerWorkspaceLifecycleHandlers } from './ipc/workspace-lifecycle-handlers';
import { registerBashTaskHandlers } from './ipc/bash-task-handlers';
import { registerBangHandlers } from './ipc/bang-handlers';
import { registerWorkflowHandlers } from './ipc/workflow-handlers';
// Plan 556 Phase 5: event recorder IPC + recording badge.
import { registerRecorderHandlers } from './ipc/recorder-handlers';
import { registerVoiceHandlers } from './ipc/voice-handlers';
import { registerHooksHandlers } from './ipc/hooks-handlers';
import { registerMcpReloadIpcHandler } from './ipc/mcp-handlers';
import { registerLazyIpcHandlers } from './ipc/lazy-ipc-registry';

// =============================================================================
// Core modules (refactored from inline code)
// =============================================================================

import { isDev, isPreviewMode, isTestMode, DEBUG_IPC, debugLog, setupDevMode, setupTestMode, initGlobalErrorHandlers, acquireSingleInstanceLock, setupSecondInstanceHandler, logEnvironmentDiagnostic } from './core/bootstrap';
import { getMainWindow, getIsQuitting, setIsQuitting, consumeCloseNoticeQuit, getIconPath, getRendererUrl, createWindow } from './core/window-manager';
import { promptQuitWhileBusy } from './core/lifecycle-dialogs';
import { attachGpuDiagnostics, formatGpuStatusLine } from './core/gpu-diagnostics';
import { checkMediaPath } from './core/media-allowlist';
import { createSafeModeWindow, getSafeModeWindow } from './core/safe-mode';
import { createTray } from './core/tray-manager';
import { setupApplicationMenu } from './core/menu-manager';
import { getIsShuttingDown, performGracefulShutdown } from './core/graceful-shutdown';
import { parseSkillFrontmatter, parseAllowedTools } from './utils/skill-parser';
import { wasLaunchedAsHidden, setAutoStart, getAutoStartFromSettings, setAutoStartToSettings } from './services/auto-start';


// =============================================================================
// App Lifecycle: lock -> boot -> db -> config -> daemon/UI
// =============================================================================

const logger = initLogger({ level: 'WARN', console: true });

// Dev mode isolated userData, error handlers, single instance lock
setupDevMode();
setupTestMode();
initGlobalErrorHandlers();

// Inline acquireSingleInstanceLock to avoid esbuild's lazy module-init issue:
// when bootstrap.ts is bundled, its module-level statements (including
// `require('electron').app`) are deferred into `bj = ye(() => { ... })`
// which only fires on first export access. Calling the bootstrap export
// here would dereference a not-yet-initialized `app` and crash with
// `Cannot read properties of undefined (reading 'isPackaged')`. Using
// main.ts's own `app` import skips that deferral because main.ts's top
// level is the bundle entry and executes synchronously.
const gotTheLock = process.env.DUYA_TEST === '1'
  ? (logger.info('Test mode: skipping single-instance lock', undefined, LogComponent.Main), true)
  : app.requestSingleInstanceLock()
  ? true
  : (app.quit(), false);

// Register the `duya-file://` custom scheme as privileged BEFORE the app is
// ready. The renderer can only load it as a subresource (e.g. an `<img>` src
// for markdown media or uploaded-image thumbnails) when it is registered as a
// standard scheme; otherwise Chromium treats it as an opaque, non-routable
// scheme and the image requests fail silently. `stream` is included so inline
// `<video>` sources also work.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'duya-file',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

// macOS file-association / Dock drag-and-drop handling.
// `open-file` fires when the user drops a file onto the Dock icon or
// double-clicks an associated file in Finder. Without a handler Electron
// silently ignores the file. `will-finish-launching` is the documented
// moment to register the listener (it fires before ready). We queue paths
// and forward them to the renderer once the main window is available.
const pendingOpenFiles: string[] = [];
app.on('will-finish-launching', () => {
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    const mainWindow = getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('system:open-file', filePath);
    } else {
      // Window not ready yet (e.g. app launched by dropping a file on the
      // Dock icon). Queue and flush after the window is created.
      pendingOpenFiles.push(filePath);
    }
  });
});

app.on('second-instance', () => {
  const mainWindow = getMainWindow();
  if (mainWindow) {
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

/**
 * Run a non-critical startup task once the main window finished loading
 * (plan 426 Phase 6.3) so it never competes with first paint. Falls back
 * to the next macrotask when the renderer already settled —
 * `did-finish-load` may fire while `await createWindow()` resolves.
 */
/**
 * Every worker process this host currently holds.
 *
 * Plan 587 C6.1. Read live from the ONE registry (`control-plane/spawned-workers.ts`)
 * rather than by asking each manager: three managers means three chances to
 * forget a spawn site, and a `db:request` refused because someone forgot is a
 * refusal with no useful diagnosis. A spawn site joins the list by registering.
 */
function collectSpawnedWorkerPids(): ReadonlySet<number> {
  return liveSpawnedWorkerPids();
}

function runAfterWindowReady(fn: () => void): void {
  const win = getMainWindow();
  if (win && !win.isDestroyed() && win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', fn);
  } else {
    setTimeout(fn, 0);
  }
}

if (gotTheLock) {
  app.whenReady().then(async () => {
    app.name = 'DUYA';

    // Publish the bundled ripgrep path (resources/ripgrep/) as
    // DUYA_RIPGREP_PATH before any agent child process can spawn, so every
    // process.env-spreading spawn site inherits it (see apps/desktop/src/main/agents/ripgrep-path.ts).
    try {
      const { publishRipgrepEnv } = await import('./agents/ripgrep-path');
      publishRipgrepEnv();
    } catch {
      // Ripgrep stays optional — the agent's grep tool falls back to its
      // Node engine when neither the bundled binary nor PATH provides rg.
    }

    // Dev-mode renderer disk cache can serve stale module transforms
    // whose `?v=<optimize hash>` imports 404 after Vite re-optimizes
    // deps with a different hash (Vite's module ETag is derived from
    // the source file, not the transformed output). Clear it once at
    // startup so dev windows always refetch fresh module graphs.
    if (!app.isPackaged) {
      session.defaultSession.clearCache().catch(() => {});
    }
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.duya.app');
    }

    // Set the application menu early so the macOS menu bar shows "DUYA"
    // (not "Electron") and standard shortcuts (Cmd+Q/W/M, Edit copy/paste)
    // work from the first frame. Must run after app.name is set so the
    // macOS app-menu label reads "DUYA".
    setupApplicationMenu();

    logEnvironmentDiagnostic();

    // GPU compositing observability (desktop performance hill-climb, agent D).
    //
    // Before this the main process had NO GPU observation at all: no
    // `getGPUFeatureStatus()`, no `getGPUInfo()`, and no listener on
    // `child-process-gone`. A GPU-process crash was therefore silent, and the
    // `gpu.compositing` metric had no producer. This observer only READS
    // state - it never changes a GPU switch, never disables hardware
    // acceleration and never enables a Chromium GPU experiment.
    //
    // A healthy GPU is an info line (same convention as the environment
    // diagnostic above); a degraded one is a warning, because software
    // compositing is exactly the kind of thing that makes a UI feel slow and
    // leaves no other trace.
    const gpuDiagnostics = attachGpuDiagnostics(app, ipcMain, logger, LogComponent.Main);
    void gpuDiagnostics
      .getStatus()
      .then((status) => {
        const line = `GPU status: ${formatGpuStatusLine(status)}`;
        if (status.compositing === 'hardware') {
          logger.info(line, undefined, LogComponent.Main);
        } else {
          logger.warn(line, undefined, LogComponent.Main);
        }
      })
      .catch((err: unknown) => {
        logger.warn(
          'GPU status unavailable',
          { error: err instanceof Error ? err.message : String(err) },
          LogComponent.Main,
        );
      });

    // ============================================================
    // Step 0.75: Subagent transcript root unification (~/.duya)
    // ============================================================
    // Commit 28c8c8bb moved OutputFileWriter transcripts from the OS
    // app-data directory to ~/.duya/subagent-transcripts. Copy any legacy
    // files so the canonical root holds everything while historical
    // <output-file> notification paths keep resolving. Idempotent; never
    // blocks startup (a handful of small copies at most).
    try {
      const { migrateSubagentTranscripts } = await import('./services/subagent-transcript-migration');
      migrateSubagentTranscripts();
    } catch (err) {
      logger.warn(
        'Subagent transcript migration failed to load; skipping',
        { error: err instanceof Error ? err.message : String(err) },
        'Main',
      );
    }

    // Project databases are independent from DUYA's application database.
    // Register this handler before boot DB initialization so renderer code can
    // never observe the preload API without its matching main-process route,
    // including when the application falls back to Safe Mode.
    // Plan 525 Phase 2.5: expose the `projects` table to the renderer so
    // downstream UI plans (Plan 530: multi-path sidebar) can read
    // `projects.paths` without re-deriving client-side.
    registerProjectEntityHandlers();

    // ============================================================
    // Step 0.5: Cross-platform CLI install (best-effort, non-blocking)
    // ============================================================
    // After the app's userData path is known (via resolveDatabasePath
    // above), attempt to install the `duya` shell wrapper. This runs
    // once per app launch; on subsequent launches, the install is
    // idempotent and quick. We do NOT block startup on failure.
    try {
      const { installCliBestEffort } = await import('./services/cliInstallAuto.js');
      void installCliBestEffort();
    } catch (err) {
      logger.warn(
        'CLI install hook failed to load; skipping auto-install',
        { error: err instanceof Error ? err.message : String(err) },
        'Main',
      );
    }

    // ============================================================
    // Step 1: Read boot.json - resolve database path
    // ============================================================
    const { dbPath } = resolveDatabasePath();

    // ============================================================
    // Step 2: Initialize Database - with Safe Mode
    // ============================================================
    const dbResult = initDatabaseFromBoot();

    if (!dbResult.success) {
      logger.error('Database initialization failed', undefined, { error: dbResult.error }, 'Main');
      registerDbHandlers();
      registerSidebarSectionsHandlers();
      registerMailboxHandlers();
      registerAgentHandlers();
      registerNetHandlers();
      createSafeModeWindow(dbResult.error || 'Unknown error', dbResult.dbPath || dbPath, getIconPath);
      return;
    }

    // Initialize core stores (shared application database + rollout files) for the
    // six core aggregates. Shares the same better-sqlite3 native binding as
    // the legacy database. See plan 328 Phase 1.
    const sqliteCtor = getSqliteCtor();
    if (sqliteCtor) {
      const coreStores = initCoreDatabase(sqliteCtor);
      if (!coreStores) {
        closeDatabase();
        createSafeModeWindow('Core database initialization or migration failed', dbResult.dbPath || dbPath, getIconPath);
        return;
      }
    } else {
      logger.warn('Skipping core database init — better-sqlite3 not loaded', undefined, 'Main');
      closeDatabase();
      createSafeModeWindow('Core database could not be initialized', dbResult.dbPath || dbPath, getIconPath);
      return;
    }

    // Install memory-state tables and merge any previous memory-state.db even
    // when the optional memory worker is disabled. It reuses the main handle.
    try {
      const database = getDatabase();
      if (!database) throw new Error('The shared application database is not initialized');
      const { bootstrap } = await import('./memory-state');
      bootstrap({ bootJsonDatabaseDir: path.dirname(database.name), database });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Memory-state database migration failed', error instanceof Error ? error : new Error(message), undefined, LogComponent.DB);
      closeCoreDatabase();
      closeDatabase();
      createSafeModeWindow(message, dbResult.dbPath || dbPath, getIconPath);
      return;
    }

    // Start Host APIs before composing the Control Plane. Its repository gets
    // approval capabilities through the authenticated client, never through
    // direct permission-table handles.
    const { startDesktopHostApi } = await import('./cli/desktop-host-api');
    await startDesktopHostApi();

    // Recover work-Session Runs whose terminal predates this boot but whose
    // project activity or Coordinator notification never got written. The
    // durable rows created here are delivered by the mailbox on the
    // Coordinator's next turn.
    try {
      const { reconcileProjectRuns } = await import('./projects/run-feedback');
      reconcileProjectRuns();
    } catch (error) {
      logger.warn('Project run reconciliation failed to start', {
        error: error instanceof Error ? error.message : String(error),
      }, 'Main');
    }

    // Plan 587 C6.1: create the Control Plane after CoreStores and the Host API
    // client are ready. `db:request` handlers reach THIS instance through
    // `getControlPlane()`.
    try {
      const { getCoreStoresOrNull } = await import('./db/core-connection');
      const { createControlPlaneRepository } = await import('./control-plane/sqlite-repository');
      const {
        getDesktopHostPermissionRequestApi,
        getDesktopHostToolApprovalApi,
        getDesktopHostRunApi,
      } = await import('./cli/desktop-host-api');
      const { createDesktopHostRunApiAdapter } = await import('./control-plane/host-run-api-adapter');
      const { createControlPlane } = await import('@duya/host/control-plane-service');
      const { roleOrigin } = await import('@duya/host/command-receipt');
      const core = getCoreStoresOrNull();
      if (core) {
        const repository = createControlPlaneRepository({
          stores: core,
          permissionRequests: getDesktopHostPermissionRequestApi(),
          toolApprovals: getDesktopHostToolApprovalApi(),
        });
        const hostRunApiRequest = createDesktopHostRunApiAdapter(getDesktopHostRunApi());
        createControlPlane({
          repository,
          // Every role the host actually spawns. A `db:request` from a pid this
          // process did not spawn is refused before dispatch.
          senderConfig: {
            // Every role a spawn site in this host registers. A `db:request`
            // from a role not on this list is refused, as is one from a pid
            // this host never spawned.
            allowedOrigins: [
              roleOrigin('chat'),
              roleOrigin('workflow-runtime'),
              roleOrigin('agent-server'),
            ],
            // Read at CHECK time, not snapshotted at boot: a worker spawned
            // after this point is still a worker this host spawned.
            trustedPids: collectSpawnedWorkerPids,
          },
          // Every durable run action uses the same typed Host Run API as CLI.
          // ControlPlaneService still authenticates the worker sender first.
          request: hostRunApiRequest,
          onUntrustedCommand: (details) => logger.warn(
            'Control Plane refused a command from an untrusted sender',
            { ...details },
            'Main',
          ),
        });
        logger.info('Control Plane created', { tables: repository.ownership.tables.length }, 'Main');
      } else {
        logger.warn('Control Plane not created — core stores are unavailable', undefined, 'Main');
      }
    } catch (err) {
      // Not fatal to boot: the app is a chat client without a Control Plane, and
      // every run action will report `repository_unbound` rather than crash a
      // turn. Loud, because a run that cannot be recorded is a run that cannot
      // be settled.
      logger.error(
        'Control Plane creation failed',
        err instanceof Error ? err : new Error(String(err)),
        undefined,
        'Main',
      );
    }

    registerDbHandlers();
    registerSidebarSectionsHandlers();

    // Plan 560 §6.2 — crash reconciliation. This process has just booted, so no
    // workflow engine is running anything yet (neither the session-anchored
    // workers nor the run-anchored runtime). Any row still sitting in a
    // RUNNING-class status is therefore stale and was left behind by a crash or
    // a hard quit. Mark them `interrupted` — never auto-resume; replaying a
    // journal is the user's explicit decision. Use the same typed Host API as
    // every other workflow-run caller.
    try {
      const { getDesktopHostWorkflowRunApi } = await import('./cli/desktop-host-api');
      const stale = await getDesktopHostWorkflowRunApi().reconcileStaleRuns([]);
      if (stale.length > 0) {
        logger.info(
          `Workflow crash reconciliation: ${stale.length} stale run(s) marked interrupted`,
          undefined,
          'Main',
        );
      }
    } catch (err) {
      logger.warn(
        'Workflow crash reconciliation failed',
        { error: err instanceof Error ? err.message : String(err) },
        'Main',
      );
    }

    // Plan 526 — merge legacy <userData>/agents channel data into the shared
    // ~/.duya/agents root before anything reads bindings/secrets. Idempotent;
    // a no-op once every legacy file has been copied.
    try {
      const { migrateLegacyAgentChannelData } = await import('./channels/legacy-root-migration');
      migrateLegacyAgentChannelData();
    } catch (err) {
      logger.warn('Legacy agents root migration failed', err instanceof Error ? err : new Error(String(err)), 'Main');
    }

    // Plan 488 P6 — per-bot inbound connectors and pending-wake rearm are
    // started after the Agent Server is listening (see spawnAgentServer().then)
    // so startup IM backlog and persisted wakes never race an unready server.

    // Plan 429 #3 cleanup strategy: sweep pre-image snapshot blobs whose
    // referencing turns no longer exist in any rollout. Delayed + detached so
    // startup latency is unaffected; a missed run simply waits for the next.
    setTimeout(() => {
      const rolloutsRoot = resolveRolloutRoot();
      void sweepUnreferencedSnapshots({
        snapshotRoot: path.join(rolloutsRoot, 'snapshots'),
        rolloutsRoot: path.join(rolloutsRoot, 'sessions'),
      }).catch((err) => {
        logger.warn(
          'Snapshot GC sweep failed',
          { error: err instanceof Error ? err.message : String(err) },
          'Main',
        );
      });
    }, 30_000).unref();

    // ============================================================
    // Step 3: ConfigStore (in-memory snapshot + TOML persistence)
    // ============================================================
    // Legacy single-active-provider migration (`migrateMultiProviderV1`) and
    // `initConfigManager` are gone: the isActive -> defaultProviderId promotion
    // is folded into `migrateConfig` (migrateSettingsJson), which runs below.
    // Provider reads go through `getProviderStore()`/`getConfigStore()`.

    // ============================================================
    // Step 4: Initialize subsystems
    // ============================================================
    const channelManager = initChannelManager([
      { name: 'config', maxReconnectAttempts: 3 },
      { name: 'toolExec', maxReconnectAttempts: 5 },
      { name: 'toolStream', maxReconnectAttempts: 5 },
      // NOTE: agentControl channel removed - Phase 7.1 of plan 53
      // Agent communication now uses HTTP+SSE via Agent Server
    ]);

    // ============================================================
    // Step 4.25: Sync builtin plugins to user-home cache (Plan 455 follow-up)
    // ============================================================
    // Populate ~/.duya/plugins/cache/builtin/<id>/<version>/ so that
    // getBuiltinCatalogEntries() finds them and the composer @mention
    // system can activate builtin plugins (github / notion / zotero / ...).
    // Must run before createWindow() so the catalog is populated on the
    // first composer interaction — the sync is fast (idempotent, mtime
    // skip) so it does not meaningfully delay window display.
    syncBuiltinPlugins();

    // Show the window as soon as DB + message-port channels are
    // registered. The renderer paints immediately, the OS can process
    // DWM input (drag/resize), and the rest of the subsystem boot below
    // can take its time without leaving the window irresponsive for the
    // first 200-500ms after launch. The previous sequence (DB →
    // lowPower → sessionManager → spawnAgentServer 15s handshake →
    // memory worker LLM init → createWindow) starved the main thread
    // and made the window non-interactive until spawnAgentServer
    // resolved.
    await createWindow();

    // Yield one event-loop tick so the OS can drain the DWM message
    // queue (the user may have already grabbed the title bar while the
    // microtask above was scheduling). Without this, the synchronous
    // init chain below — initLowPower / migrateConfig / memory worker
    // LLM init — would still hold the main thread for ~100-300ms and
    // the titlebar would freeze briefly even though BrowserWindow
    // already exists. setImmediate runs on the next libuv poll phase,
    // interleaved with the OS-level input pump.
    await new Promise<void>((resolve) => setImmediate(resolve));

    // ============================================================
    // Step 4.26: Register the plugins the installer ships with
    // ============================================================
    // The seed above put the shipped plugins in the user-home cache, so they
    // are in the store. This registers them as installed, so a user who never
    // opens the store still gets them — the builtin manifest decides whether
    // each one starts enabled.
    //
    // It runs after the window is up on purpose: registering copies files,
    // and there is no reason to hold up the first paint for it.
    void applyBuiltinPluginDefaults()
      .then((outcome) => {
        if (outcome.installed.length > 0 || outcome.updated.length > 0) {
          logger.info(
            'Builtin plugins registered',
            {
              installed: outcome.installed,
              updated: outcome.updated,
              failed: outcome.failed.map((item) => item.id),
            },
            'Main',
          );
        }
      })
      .catch((error: unknown) => {
        logger.error(
          'Builtin plugin registration failed',
          error instanceof Error ? error : new Error(String(error)),
          undefined,
          'Main',
        );
      });

    // Plan 426 Phase 3: resolve performance.lowPower BEFORE any child
    // processes spawn — the agent server inherits DUYA_LOW_POWER from
    // process.env, and main services read isLowPowerEnabled() live.
    initLowPower();

    initSessionManager();

    // Recap service for session context recovery
    const recapService = new RecapService(getSessionManager);
    registerRecapHandlers(recapService);

    // End-of-turn suggestions (the next prompt the worker predicted)
    registerTurnSuggestionHandlers();

    registerAgentHandlers();
    registerProviderIpcHandlers();
    registerNetHandlers();
    registerGatewayIpcHandlers();
    // Plan 202: register mailbox handlers in the success path
    // too. Previously they were only registered in the
    // database-init failure branch, so the renderer's
    // `mailbox:list` calls returned "No handler registered".
    registerMailboxHandlers();
    registerTerminalHandlers();
    // ============================================================
    // Step 4.5: Start Agent Server (HTTP+SSE for Agent communication)
    // ============================================================
    // Fire-and-forget: the handshake can take up to 15s and the main
    // thread would otherwise stay blocked on this await, leaving the
    // newly-shown window irresponsive. The agent server registers its
    // own IPC bridge via the db-bridge (db:request messages), so the
    // renderer can still queue requests while the server is warming up;
    // the agent-process-pool fallbacks cover the gap.
    {
      const { spawnAgentServer, stopAgentServer } = await import('./agents/agent-server-lifecycle');
      void spawnAgentServer()
        .then(async (port) => {
          logger.info('Agent Server started', { port }, 'Main');
          // Start per-bot inbound connectors and re-arm persisted wakes only
          // after the Agent Server is ready to accept runs.
          try {
            const { rearmPendingWakes } = await import('./wake/wake-rearm');
            await rearmPendingWakes();
          } catch (err) {
            logger.warn(
              'Pending wakes rearm failed',
              { error: err instanceof Error ? err.message : String(err) },
              'Main',
            );
          }
          try {
            const { getBotConnectorManager } = await import('./channels/connector-runtime');
            getBotConnectorManager().start();
          } catch (err) {
            logger.warn(
              'Bot connector runtime failed to start',
              { error: err instanceof Error ? err.message : String(err) },
              'Main',
            );
          }
        })
        .catch((error) => {
          logger.error('Failed to start Agent Server', error instanceof Error ? error : new Error(String(error)), undefined, 'Main');
        });

      // Register shutdown handler for Agent Server
      const { getIsShuttingDown } = await import('./core/graceful-shutdown');
      const originalIsShuttingDown = getIsShuttingDown();
      // Agent Server will be stopped by graceful shutdown
    }

    try {
      initAgentProcessPool();
    } catch (error) {
      logger.error('Failed to initialize agent process pool', error instanceof Error ? error : new Error(String(error)), undefined, 'Main');
    }

    // Hot reload: manual edits to config.toml `mcp_servers` are picked up
    // without restarting DUYA (ConfigStore watches the file; this forwards
    // the change to the worker reload path).
    subscribeMcpConfigHotReload();

    // One-time migration of legacy config sources into config.toml
    // (plan 334, Phase 3). Idempotent: skips once config.toml exists.
    try {
      const configPath = resolveConfigTomlPath();
      const db = getDatabase();
      if (db) {
        migrateConfig(db, {
          store: getConfigStore(),
          configPath,
          secretsPath: path.join(path.dirname(configPath), 'secrets.json'),
        });
        // Cron definitions converge into the single-source cronjob.toml.
        migrateCronJobsToFile(db, {
          configPath,
          cronFilePath: defaultCronFilePath(),
        });
      }
    } catch (error) {
      logger.error('Failed to migrate legacy config to config.toml', error instanceof Error ? error : new Error(String(error)), undefined, 'Main');
    }

    try {
      const scheduler = initAutomationScheduler();
      initRoutineListenerHub(scheduler.getCronStore());
    } catch (error) {
      logger.error('Failed to initialize automation scheduler', error instanceof Error ? error : new Error(String(error)), undefined, 'Main');
    }
    // Plan 99 G2: honour `channels.auto_start` at boot. When the user
    // (or a packaged install default) leaves the setting ON, we spawn the
    // gateway once the agent server is up; otherwise we wait for an
    // explicit `gateway:start` IPC from the renderer. This replaces the
    // previous behaviour where gateway would never come up unless the
    // user toggled the Bridge section in Settings.
    try {
      void getDesktopGatewayService().startIfAutoStartEnabled().then((started) => {
        if (started) {
          logger.info('Gateway auto-start initiated through Host gateway service', undefined, 'Main');
        } else {
          logger.info('Gateway auto-start skipped (disabled or no enabled platforms)', undefined, 'Main');
        }
      }).catch((error) => {
        logger.error(
          'Gateway failed to become ready during auto-start',
          error instanceof Error ? error : new Error(String(error)),
          undefined,
          'Main',
        );
      });
    } catch (error) {
      logger.error('Failed to auto-start gateway', error instanceof Error ? error : new Error(String(error)), undefined, 'Main');
    }


    // Shared OS context producer used by Wake, Orb, and context consumers.
    try {
      const { setRecorderProcessDaemonOptions, getRecorderProcessDaemon } =
        await import('./services/recorder/process-daemon');
      const configStore = getConfigStore();
      const wakeEnabled = (configStore.getByPath('wake.enabled') ?? true) !== false;
      if (wakeEnabled) {
        const resolved = await resolveComputerUseDaemonEntry();
        if (resolved) {
          const { entry, runtime } = resolved;
          setRecorderProcessDaemonOptions({
            entry,
            runtime,
            cwd: path.dirname(entry),
            contextDir: path.join(homedir(), '.duya', 'context'),
          });
          await getRecorderProcessDaemon().start();
        } else {
          logger.info(
            'ComputerUseDaemon entry not found; skipping spawn. ' +
              'Set DUYA_COMPUTER_USE_DEMO_ENTRY or place the daemon as a sibling checkout (../computer-use-demo).',
            undefined,
            'Main',
          );
        }
      }
    } catch (error) {
      logger.error(
        'Failed to start shared OS context daemon',
        error instanceof Error ? error : new Error(String(error)),
        undefined,
        'Main',
      );
    }


    // ============================================================
    // Step 0.9: Wake Agent hotkey + Orb (Plan 453 Task E)
    // ============================================================
    // Registers the global hotkey + IPC handlers + wires the orb
    // window accessor so the orb IPC can send `main → orb` messages.
    // The actual orb BrowserWindow is created lazily on first wake.
    try {
      const { initializeWakeService, defaultOrbPosition } =
        await import('./services/wake');
      const { registerOrbHandlers, setOrbWindowAccessor } =
        await import('./ipc/orb');
      const configStore = getConfigStore();
      const wakeEnabled = (configStore.getByPath('wake.enabled') ?? true) !== false;
      if (wakeEnabled) {
        // Default trigger: Shift+= pressed twice within 600ms.
        // Mirrors the daemon's own Shift++= trigger so the user
        // only learns one combo. Ctrl+Shift+Space is the previous
        // default and remains available via config.toml [wake]
        // .shortcut override.
        const shortcut = (configStore.getByPath('wake.shortcut') as string | undefined) ??
          'Shift+=';
        const wake = initializeWakeService({
          defaultShortcut: shortcut,
          doubleTap: true,
          doubleTapWindowMs: 600,
          // Dev: vite serves the orb entry at /packages/ui/src/orb/ (multi-input
          // keeps the source-relative path). Vite runs on port 3000
          // in this project (see package.json electron:dev).
          orbDevUrl: !app.isPackaged
            ? (process.env.DUYA_ORB_DEV_URL ?? 'http://localhost:3000/packages/ui/src/orb/')
            : undefined,
          orbResourcesPath: app.isPackaged
            ? path.join(process.resourcesPath, 'orb')
            : undefined,
        });
        // Restore persisted position if available.
        const persisted = configStore.getByPath('wake.orb') as
          | { x?: number; y?: number; displayId?: number }
          | undefined;
        if (persisted && typeof persisted.x === 'number' && typeof persisted.y === 'number') {
          wake.setPosition({
            x: persisted.x,
            y: persisted.y,
            displayId: typeof persisted.displayId === 'number' ? persisted.displayId : 0,
          });
        } else {
          wake.setPosition(defaultOrbPosition());
        }
        // Phase F (Plan session-floater): restore the persisted session
        // envelope so a reload (or just reopening the orb) shows the
        // previous conversation. Best-effort; missing/corrupt entries
        // fall back to an empty session inside wake.loadSession().
        if (typeof wake.loadSession === 'function') {
          wake.loadSession();
        }
        // Wire orb IPC handlers + accessor for `main → orb` sends.
        registerOrbHandlers();
        setOrbWindowAccessor(() => wake.getOrbWindow());
        logger.info(
          'Wake service initialized',
          { shortcut },
          'Main',
        );
      }
    } catch (error) {
      logger.error(
        'Failed to initialize wake service',
        error instanceof Error ? error : new Error(String(error)),
        undefined,
        'Main',
      );
    }

    // ============================================================
    // Memory worker (Plan 305, shadow mode)
    // ============================================================
    // Gated by DUYA_MEMORY_ENABLED (legacy DUYA_MEMORY_V2_ENABLED still
    // honored). When enabled, bootstraps the memory-state DB (next to
    // duya-main.db), constructs an LLM client from the active provider,
    // and starts the long-lived worker that runs Stage 1 extraction +
    // outbox sweeper + reconcile.
    //
    // Shadow mode: writes only to memory-state.db and ~/.duya/memory
    // projection files. Never touches packages/agent/src/memory/.
    //
    // Memory worker: reads from config.toml via ConfigStore first (user setting),
    // with env var override for development/testing.
    // DUYA_MEMORY_ENABLED env var takes precedence over config.toml for explicit opt-in/opt-out.
    const { syncMemoryToggleFromHostSettings, startMemoryWorkerFromConfig } = await import('./memory/worker-bootstrap');
    await syncMemoryToggleFromHostSettings();
    const memoryExplicitOff = process.env.DUYA_MEMORY_ENABLED === '0' || process.env.DUYA_MEMORY_ENABLED === 'false'
      || process.env.DUYA_MEMORY_V2_ENABLED === '0' || process.env.DUYA_MEMORY_V2_ENABLED === 'false';
    const memoryExplicitOn = process.env.DUYA_MEMORY_ENABLED === '1' || process.env.DUYA_MEMORY_ENABLED === 'true'
      || process.env.DUYA_MEMORY_V2_ENABLED === '1' || process.env.DUYA_MEMORY_V2_ENABLED === 'true';
    let memoryEnabled = false;
    if (memoryExplicitOn) {
      memoryEnabled = true;
    } else if (memoryExplicitOff) {
      memoryEnabled = false;
    } else {
      // No env override: read from config.toml via ConfigStore (default false per schema)
      const configStore = getConfigStore();
      memoryEnabled = configStore.getByPath('memory.memory_enabled') === true;
    }
    if (memoryEnabled) {
      const outcome = await startMemoryWorkerFromConfig();
      if (outcome === 'started') {
        logger.info('Memory worker started (shadow mode)', undefined, LogComponent.DB);
      } else if (outcome !== 'no-llm') {
        logger.warn('Memory worker boot start outcome', { outcome }, LogComponent.DB);
      }
    }

    // Apply app auto-start setting (Windows login)
    const autoStartValue = getAutoStartFromSettings();
    if (autoStartValue) {
      setAutoStart(true);
    }

    // ============================================================
    // Step 5.5: Register custom file protocol for widget image embedding
    // ============================================================
    protocol.handle('duya-file', async (request) => {
      try {
        const url = new URL(request.url);
        let filePath = decodeURIComponent(url.pathname);

        // Windows drive-letter recovery: Chromium normalizes a generated
        // `duya-file:///C:/...` (three slashes, drive in the pathname) into
        // `duya-file://c/...` (drive promoted to the URL host, colon dropped)
        // because the scheme is registered `standard`. When the host is a
        // single letter, it is the drive — put it back in front of the
        // pathname so the drive-normalization below can restore `C:\...`.
        if (process.platform === 'win32' && /^[a-zA-Z]$/.test(url.host || '')) {
          filePath = `/${url.host}:${filePath}`;
        }

        // Windows absolute paths may arrive as `/e:/...` (drive + colon) or
        // `/e/...` (git-bash/WSL style, drive letter without a colon). Normalize
        // both to `e:/...` so `readFile` resolves from the drive root. Genuine
        // Unix paths (`/home/...`) are left untouched.
        if (process.platform === 'win32' && /^\/[a-zA-Z](?:\/|:)/.test(filePath)) {
          const drive = filePath[1];
          const afterDrive = filePath.slice(2); // starts with ':' or '/'
          filePath = `${drive}:${afterDrive[0] === ':' ? afterDrive.slice(1) : afterDrive}`;
        }
        filePath = filePath.replace(/\//g, path.sep);

        // Plan 583 ISS-02: refuse anything that is not embeddable media
        // inside an app-owned root. Model-authored markdown can steer this
        // handler at any absolute path, so the extension and root gates are
        // both mandatory. See electron/core/media-allowlist.ts.
        const decision = checkMediaPath(filePath);
        if (!decision.allowed) {
          logger.warn('duya-file request refused', { reason: decision.reason }, LogComponent.Main);
          return new Response('Not Found', { status: 404 });
        }

        const data = await fs.promises.readFile(filePath);

        return new Response(data, {
          status: 200,
          headers: { 'Content-Type': decision.mimeType, 'Cache-Control': 'public, max-age=3600' },
        });
      } catch {
        return new Response('Not Found', { status: 404 });
      }
    });

    // ============================================================
    // Step 6: Launch UI
    // ============================================================
    // ============================================================
    // Step 7: Deferred non-critical services (plan 426 Phase 6.3)
    // ============================================================
    // Browser downloads and the CLI API server don't block first paint —
    // initialize them after the main window finished loading.
    runAfterWindowReady(() => {
      void (async () => {
        // Recap service and tray depend on the main window handle, which
        // is only valid after createWindow. They used to run inline just
        // after createWindow; with the new sequence they are deferred
        // to did-finish-load alongside the rest of the boot work.
        recapService.init(getMainWindow()!);
        createTray();

        // Flush any files queued before the window was ready (macOS
        // open-file events that arrived during cold launch from
        // Dock/Finder).
        const mainWindow = getMainWindow();
        if (mainWindow && pendingOpenFiles.length > 0) {
          for (const f of pendingOpenFiles.splice(0)) {
            mainWindow.webContents.send('system:open-file', f);
          }
        }

        // Auto updater: was previously initialized in
        // window-manager.ts did-finish-load. Moved here so the first-paint
        // path stays clean and the updater can reach the renderer through
        // the main window handle.
        if (mainWindow) {
          try {
            initUpdater(mainWindow);
            logger.info('Auto updater initialized', undefined, 'Main');
          } catch (err) {
            logger.error(
              'Failed to initialize auto updater',
              err instanceof Error ? err : new Error(String(err)),
              undefined,
              'Main',
            );
          }
        }

        try {
          const { getDesktopHostLocalSettingsApi } = await import('./cli/desktop-host-api');
          const settings = getDesktopHostLocalSettingsApi();
          attachBrowserDownloadHandler(await settings.getSetting('browserDownloadPath'));
        } catch (error) {
          logger.error('Failed to initialize Browser downloads', error instanceof Error ? error : new Error(String(error)), undefined, 'Main');
        }
      })();

      void (async () => {
        try {
          const { startCliApiServer } = await import('./cli/cli-api-server');
          const handle = await startCliApiServer();
          logger.info('CLI API server listening', { port: handle.port, pid: process.pid }, 'Main');
        } catch (error) {
          logger.error(
            'Failed to start CLI API server',
            error instanceof Error ? error : new Error(String(error)),
            undefined,
            'Main',
          );
        }
      })();
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow().then(() => {
          const mw = getMainWindow();
          if (mw) recapService.init(mw);
        });
      } else {
        const mw = getMainWindow();
        if (mw) mw.show();
      }
    });
  });
}

// Register IPC handlers
registerSystemHandlers();
registerIdeHandlers();
registerSettingsHandlers();
registerSkillsHandlers();
registerFilesHandlers();
registerLoggerHandlers();
registerUpdaterHandlers();
registerAgentServerHandlers();
registerDuyaLinkHandlers();
// ============================================================
// Step 4.5b: Seed + sync plugin marketplaces (Plan 455).
//
// Seeding is synchronous and offline — it only writes the default
// `official` entry into config.toml. The git sync then runs best-effort
// in the background: failures (offline, repo unavailable) leave the
// marketplace marked unsynced and the rest of startup proceeds.
// ============================================================
try {
  ensureOfficialMarketplace();
  void syncAllMarketplaces().then((outcomes) => {
    for (const outcome of outcomes) {
      if (outcome.error) {
        logger.warn(
          'Marketplace sync failed (non-fatal)',
          { marketplace: outcome.marketplace, error: outcome.error },
          'Main',
        );
      }
    }
  });
} catch (err) {
  logger.warn(
    'Marketplace seeding failed (non-fatal)',
    { error: err instanceof Error ? err.message : String(err) },
    'Main',
  );
}
registerPluginHandlers();
registerPluginAppHostHandlers();
registerAppConnectionHandlers();
// Plan 460: register connector declarations from enabled plugins'
// `.app.json` files (idempotent; safe to run before any connection exists).
try {
  reconcilePluginAppDeclarations();
} catch (err) {
  logger.warn(
    'Plugin connector declaration reconcile failed (non-fatal)',
    { error: err instanceof Error ? err.message : String(err) },
    'Main',
  );
}
// Plan (boot rehydrate): silently restore remote MCP sessions that died
// during the previous run, using the stored refresh token + dynamic
// client identity. Runs once during boot so the UI shows the connected
// state without forcing a browser OAuth flow. Non-fatal — failures
// leave rows in `error` so the user can still force a re-auth via
// the toggle.
//
// Wrapped in an async IIFE rather than awaited at module top level: the
// Electron bundle is built as CommonJS (`scripts/build-electron.mjs`), and
// esbuild rejects top-level await under `cjs`, so the bare `await` here
// failed `npm run electron:build` outright — which blocks the release build
// and every Playwright E2E run. The IIFE is the pattern the other boot
// tasks in this file already use, and the surrounding try/catch keeps the
// failure non-fatal exactly as before.
void (async () => {
  try {
    await getAppConnectionService().rehydrateRemoteMcpConnections();
  } catch (err) {
    logger.warn(
      'Remote MCP rehydrate failed (non-fatal)',
      { error: err instanceof Error ? err.message : String(err) },
      'Main',
    );
  }
})();
// Lazy groups: the module graphs behind these channels are only needed once
// the corresponding UI is used, so the real handlers load on first invoke.
registerLazyIpcHandlers({
  label: 'capability-management',
  channels: ['capability-management:snapshot'],
  load: async (register) => {
    const mod = await import('./ipc/capability-management-handlers');
    mod.registerCapabilityManagementHandlers(register);
  },
});
registerLazyIpcHandlers({
  label: 'import',
  channels: [
    'import:detect',
    'import:scan',
    'import:apply',
    'import:rollback',
    'import:history',
  ],
  load: async (register) => {
    const mod = await import('./import/import-handlers');
    mod.registerImportHandlers(register);
  },
});
registerBrowserCookieHandlers();
registerGitHandlers();
// Plan 621 slice F: the renderer's window onto the Host's checkout and
// integration observations.
registerWorkspaceLifecycleHandlers();
// Project-first: the renderer's window onto the project's unified state, its
// coordinator conversation and the per-session control lease.
registerProjectWorkspaceHandlers();
// Plan 552 Phase 7: workflow console reads (run list / journal).
registerWorkflowHandlers();
// Plan 556 Phase 5: recorder control + session library + badge overlay.
registerRecorderHandlers();
registerBotChannelHandlers();
registerGroupHandlers();
registerBotHandlers();
registerMemoryListHandlers();
registerMemorySystemLogHandlers();
registerMemoryRagRebuildHandler();
registerMemoryWakeupHandlers();
registerVoiceHandlers();
registerHooksHandlers();
registerMcpReloadIpcHandler();
// Plan 566: background bash task output reads for the side panel viewer.
registerBashTaskHandlers();
// Composer `!cmd` bash-prefix mode (minimax/codex parity): the renderer sends
// the raw command line, the main process runs it in a shell with a bounded
// timeout and returns the captured output.
registerBangHandlers();
// Detached panel windows: a side panel can leave the column tree and
// become its own OS window. The main window keeps the layout; this
// registration only owns the window lifecycle.
registerPanelWindowHandlers();
// `/doctor` and `/init`: the desktop side of the two slash commands. The
// diagnostics report is assembled in this process (the Desktop IS the Host),
// and `/init` writes the repository-root AGENTS.md for a session.
registerDiagnosticsHandlers();
registerAgentsMdHandlers();

// =============================================================================
// Graceful Shutdown
// =============================================================================

app.on('window-all-closed', async () => {
  const { getIsQuitting } = require('./core/window-manager');
  if (getIsQuitting()) {
    const SHUTDOWN_TIMEOUT_MS = 10000;
    const shutdownPromise = performGracefulShutdown();

    const forceQuitTimeout = setTimeout(() => {
      logger.warn('window-all-closed shutdown timeout exceeded, forcing quit', undefined, 'Main');
      app.exit(0);
    }, SHUTDOWN_TIMEOUT_MS);

    try {
      await shutdownPromise;
      clearTimeout(forceQuitTimeout);
    } catch (err) {
      logger.error('Graceful shutdown failed in window-all-closed', err instanceof Error ? err : new Error(String(err)), undefined, 'Main');
      clearTimeout(forceQuitTimeout);
      app.exit(1);
    }

    if (process.platform !== 'darwin') {
      app.quit();
    }
  }
});

/**
 * Ask before quitting while agent runs are still streaming.
 *
 * Hiding the window costs nothing, quitting discards in-flight work, so the
 * two are not the same gesture. The count is local — no Host RPC — which is
 * why this needs no timeout; an unreadable count before the session manager
 * is up means there is nothing running yet.
 */
async function confirmQuitWithRunningWork(): Promise<boolean> {
  if (isTestMode) return true;
  // The close notice's Quit button already answered this question.
  if (consumeCloseNoticeQuit()) return true;
  let streaming = 0;
  try {
    streaming = getSessionManager().getStreamingSessionCount();
  } catch {
    return true;
  }
  if (streaming <= 0) return true;
  // A dialog that cannot be shown must not silently discard the runs.
  return promptQuitWhileBusy(getMainWindow(), streaming).catch(() => false);
}

app.on('before-quit', (event) => {
  if (getIsShuttingDown()) return;
  event.preventDefault();

  const SHUTDOWN_TIMEOUT_MS = 10000;
  const startShutdown = () => {
    const shutdownPromise = performGracefulShutdown();

    const forceQuitTimeout = setTimeout(() => {
      logger.warn('Global shutdown timeout exceeded, forcing quit', undefined, 'Main');
      app.exit(0);
    }, SHUTDOWN_TIMEOUT_MS);

    shutdownPromise.then(() => {
      clearTimeout(forceQuitTimeout);
      app.quit();
    }).catch((err) => {
      logger.error('Graceful shutdown failed', err instanceof Error ? err : new Error(String(err)), undefined, 'Main');
      clearTimeout(forceQuitTimeout);
      app.exit(1);
    });
  };

  void (async () => {
    if (!(await confirmQuitWithRunningWork())) {
      logger.info('Quit cancelled while agent runs were streaming', undefined, 'Main');
      return;
    }
    startShutdown();
  })();
});

/** Resolve the bundled or development entry point for the shared OS context daemon. */
async function resolveComputerUseDaemonEntry(): Promise<
  { entry: string; runtime: string } | null
> {
  const fs = await import('node:fs/promises');
  const pathMod = await import('node:path');
  const envEntry = process.env.DUYA_COMPUTER_USE_DEMO_ENTRY;
  if (envEntry) {
    try {
      await fs.access(envEntry);
      const runtime = /\.js$/.test(envEntry)
        ? process.execPath
        : pathMod.join(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
      return { entry: envEntry, runtime };
    } catch {
      logger.warn(`DUYA_COMPUTER_USE_DEMO_ENTRY="${envEntry}" does not resolve; falling back to discovery`, undefined, 'Main');
    }
  }

  const prodEntry = pathMod.join(process.resourcesPath ?? '', 'computer-use-demo', 'dist', 'main.js');
  try {
    await fs.access(prodEntry);
    return { entry: prodEntry, runtime: process.execPath };
  } catch {
    // Not packaged; try the development checkout.
  }

  const tsxBin = pathMod.join(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const candidates = [app.getAppPath(), process.cwd()].map((root) =>
    pathMod.join(root, '..', 'computer-use-demo', 'src', 'main.ts'),
  );
  for (const entry of candidates) {
    try {
      await fs.access(entry);
      await fs.access(tsxBin);
      return { entry, runtime: tsxBin };
    } catch {
      // Try the next checkout root.
    }
  }
  return null;
}
