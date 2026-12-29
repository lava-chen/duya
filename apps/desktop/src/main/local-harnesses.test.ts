import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelClient } from "@duya-ai/client-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  desktopLocalHarnesses,
  type LocalHarnessManagerAdapter,
} from "./local-harnesses";

function createFakeClient() {
  return {
    harnesses: {
      register: vi.fn(async () => ({ registered: true })),
      unregister: vi.fn(async () => ({ unregistered: true })),
    },
    close: vi.fn(),
  } as unknown as KernelClient & { close: ReturnType<typeof vi.fn> };
}

function createFakeManager(): {
  [K in keyof LocalHarnessManagerAdapter]: ReturnType<typeof vi.fn>;
} {
  return {
    inspectHarnessInstallCandidate: vi.fn((sourceDir: string) => ({
      id: "community:demo",
      name: "Demo",
      version: "1.0.0",
      harnessName: "demo-harness",
      protocolId: "demo/v1",
      trustTier: "local_trusted",
      entrypoint: { program: "node", args: ["./index.mjs"] },
      workerCount: 0,
      integrity: "sha256-abc",
      approval: "community:demo@sha256-abc",
      sourceDir,
    })),
    installLocalHarness: vi.fn(async () => ({
      id: "community:demo",
      version: "1.0.0",
      harnessName: "demo-harness",
      integrity: "sha256-abc",
      enabled: true,
      registered: ["demo-harness"],
      unregistered: [],
      message: "Installed community:demo 1.0.0.",
    })),
    uninstallLocalHarness: vi.fn(async () => ({
      id: "community:demo",
      registered: [],
      unregistered: ["demo-harness"],
      message: "Uninstalled community:demo.",
    })),
    setLocalHarnessEnabled: vi.fn(async ({ id, enabled }: { id: string; enabled: boolean }) => ({
      id,
      enabled,
      registered: enabled ? ["demo-harness"] : [],
      unregistered: enabled ? [] : ["demo-harness"],
      message: `${enabled ? "Enabled" : "Disabled"} ${id}.`,
    })),
    syncLocalHarnessesToKernel: vi.fn(async () => ({
      registered: ["demo-harness"],
      unregistered: [],
      defaultHarnessName: "demo-harness",
      diagnostics: [],
    })),
  };
}

describe("desktopLocalHarnesses", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeTempResources(withBundledPlugins: boolean): string {
    const dir = mkdtempSync(join(tmpdir(), "duya-local-harnesses-"));
    dirs.push(dir);
    if (withBundledPlugins) mkdirSync(join(dir, "bundled-plugins"), { recursive: true });
    return dir;
  }

  it("bootstraps idempotently per socket and coalesces concurrent calls", async () => {
    const resourcesPath = makeTempResources(true);
    const client = createFakeClient();
    const manager = createFakeManager();
    let resolveSync!: (value: {
      registered: string[];
      unregistered: string[];
      defaultHarnessName: string | null;
      diagnostics: [];
    }) => void;
    manager.syncLocalHarnessesToKernel.mockImplementationOnce(
      () => new Promise(resolve => { resolveSync = resolve; }),
    );
    const connectClient = vi.fn(async () => client);
    const ensureModelProviders = vi.fn(async () => ({
      prefix: "/models/",
      socketPath: "/tmp/model-provider.sock",
      stop: vi.fn(async () => {}),
    }));
    const loadModelProfiles = vi.fn(() => [
      { id: "default", protocol: "openai" as const, upstreamModel: "gpt-4o" },
    ]);

    const controller = desktopLocalHarnesses(
      { localSocketPath: () => "/tmp/k1.sock", localPluginDataDir: () => "/tmp/data" },
      {
        isPackaged: true,
        resourcesPath,
        execPath: "/Applications/Duya.app/Contents/MacOS/Duya",
        env: {},
        connectClient,
        ensureModelProviders,
        loadModelProfiles,
        manager: manager as unknown as LocalHarnessManagerAdapter,
      },
    );

    const p1 = controller.bootstrap();
    const p2 = controller.bootstrap();
    await new Promise(resolve => setImmediate(resolve));
    expect(connectClient).toHaveBeenCalledTimes(1);
    expect(ensureModelProviders).toHaveBeenCalledTimes(1);
    resolveSync({
      registered: ["demo-harness"],
      unregistered: [],
      defaultHarnessName: "demo-harness",
      diagnostics: [],
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(manager.syncLocalHarnessesToKernel).toHaveBeenCalledWith(
      expect.objectContaining({
        dataDir: "/tmp/data",
        bundledPluginDirs: [join(resourcesPath, "bundled-plugins")],
        nodeProgram: "/Applications/Duya.app/Contents/MacOS/Duya",
        nodeEnv: { ELECTRON_RUN_AS_NODE: "1" },
      }),
    );

    // Subsequent bootstrap on the same socket is a cached no-op.
    const r3 = await controller.bootstrap();
    expect(r3.registered).toEqual(["demo-harness"]);
    expect(connectClient).toHaveBeenCalledTimes(1);
    expect(manager.syncLocalHarnessesToKernel).toHaveBeenCalledTimes(1);
  });

  it("does not block harness bootstrap when model profiles fail to load or mount", async () => {
    const client = createFakeClient();
    const manager = createFakeManager();
    const controller = desktopLocalHarnesses(
      { localSocketPath: () => "/tmp/k1.sock", localPluginDataDir: () => "/tmp/data" },
      {
        isPackaged: false,
        execPath: "/usr/bin/node",
        connectClient: vi.fn(async () => client),
        loadModelProfiles: vi.fn(() => { throw new Error("models.json unreadable"); }),
        ensureModelProviders: vi.fn(),
        manager: manager as unknown as LocalHarnessManagerAdapter,
      },
    );

    const result = await controller.bootstrap();
    expect(result.registered).toEqual(["demo-harness"]);
    expect(manager.syncLocalHarnessesToKernel).toHaveBeenCalledTimes(1);
  });

  it("inspects, installs, toggles, and uninstalls while keeping client optional", async () => {
    const client = createFakeClient();
    const manager = createFakeManager();
    const connectClient = vi.fn(async () => client);
    const controller = desktopLocalHarnesses(
      { localSocketPath: () => "/tmp/k1.sock", localPluginDataDir: () => "/tmp/data" },
      {
        isPackaged: false,
        execPath: "/usr/bin/node",
        bundledPluginDirs: ["/opt/extra-plugins"],
        connectClient,
        manager: manager as unknown as LocalHarnessManagerAdapter,
      },
    );

    const inspected = await controller.inspect("/tmp/demo-pkg");
    expect(inspected.id).toBe("community:demo");
    expect(manager.inspectHarnessInstallCandidate).toHaveBeenCalledWith("/tmp/demo-pkg");

    const installed = await controller.install("/tmp/demo-pkg");
    expect(installed.enabled).toBe(true);
    expect(manager.installLocalHarness).toHaveBeenCalledWith(
      expect.objectContaining({
        dataDir: "/tmp/data",
        bundledPluginDirs: ["/opt/extra-plugins"],
        sourceDir: "/tmp/demo-pkg",
        trust: true,
        approvedIntegrity: inspected.integrity,
        nodeProgram: "/usr/bin/node",
        nodeEnv: {},
      }),
    );
    expect(client.close).toHaveBeenCalledTimes(1);

    const disabled = await controller.setEnabled("community:demo", false);
    expect(disabled.enabled).toBe(false);
    expect(manager.setLocalHarnessEnabled).toHaveBeenCalledWith(
      expect.objectContaining({ id: "community:demo", enabled: false }),
    );

    const removed = await controller.uninstall("community:demo");
    expect(removed.unregistered).toEqual(["demo-harness"]);
    expect(manager.uninstallLocalHarness).toHaveBeenCalledWith(
      expect.objectContaining({ id: "community:demo" }),
    );

    await expect(controller.install("/tmp/demo-pkg")).rejects.toThrow(/review/i);
    await controller.inspect("/tmp/demo-pkg");
    // When the local socket is absent, install still succeeds without a Kernel client.
    connectClient.mockRejectedValueOnce(Object.assign(new Error("no socket"), { code: "ENOENT" }));
    await controller.install("/tmp/demo-pkg");
    const lastInstallArgs = manager.installLocalHarness.mock.calls.at(-1)?.[0];
    expect(lastInstallArgs.client).toBeUndefined();
  });

  it("resets cached bootstrap state and tracked templates", async () => {
    const client = createFakeClient();
    const manager = createFakeManager();
    const connectClient = vi.fn(async () => client);
    const controller = desktopLocalHarnesses(
      { localSocketPath: () => "/tmp/k1.sock", localPluginDataDir: () => "/tmp/data" },
      {
        isPackaged: false,
        execPath: "/usr/bin/node",
        connectClient,
        loadModelProfiles: vi.fn(() => []),
        manager: manager as unknown as LocalHarnessManagerAdapter,
      },
    );

    await controller.bootstrap();
    expect(connectClient).toHaveBeenCalledTimes(1);

    controller.reset();
    await controller.bootstrap();
    expect(connectClient).toHaveBeenCalledTimes(2);
    const lastSyncArgs = manager.syncLocalHarnessesToKernel.mock.calls.at(-1)?.[0];
    expect([...lastSyncArgs.previousTemplateNames]).toEqual([]);
  });

  it("forces a fresh sync and tracks updated template names", async () => {
    const client = createFakeClient();
    const manager = createFakeManager();
    manager.syncLocalHarnessesToKernel
      .mockResolvedValueOnce({
        registered: ["alpha"],
        unregistered: [],
        defaultHarnessName: "alpha",
        diagnostics: [],
      })
      .mockResolvedValueOnce({
        registered: ["beta"],
        unregistered: ["alpha"],
        defaultHarnessName: "beta",
        diagnostics: [],
      });

    const controller = desktopLocalHarnesses(
      { localSocketPath: () => "/tmp/k1.sock", localPluginDataDir: () => "/tmp/data" },
      {
        isPackaged: false,
        execPath: "/usr/bin/node",
        connectClient: vi.fn(async () => client),
        loadModelProfiles: vi.fn(() => []),
        manager: manager as unknown as LocalHarnessManagerAdapter,
      },
    );

    await controller.bootstrap();
    const synced = await controller.sync();
    expect(synced.registered).toEqual(["beta"]);
    expect([...manager.syncLocalHarnessesToKernel.mock.calls[1][0].previousTemplateNames]).toEqual(["alpha"]);
  });
});
