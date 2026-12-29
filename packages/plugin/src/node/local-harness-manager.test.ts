import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContractSlotBindingRecord } from "@duya-ai/protocol";
import {
  inspectHarnessInstallCandidate,
  installLocalHarness,
  setLocalHarnessEnabled,
  syncLocalHarnessesToKernel,
  uninstallLocalHarness,
  type HarnessRegistryClient,
  type ResolvedHarnessCommandSpec,
} from "./index.js";
import { localHarnessDirectoryName } from "./harness-artifact.js";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeArtifact(
  dir: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = { "dist/index.js": "export {};\n" },
): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "duya-plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function makeFakeClient() {
  const calls: Array<
    | { type: "register"; name: string; spec: ResolvedHarnessCommandSpec; contractSlots?: Readonly<Record<string, ContractSlotBindingRecord>> }
    | { type: "unregister"; name: string }
  > = [];
  const client: HarnessRegistryClient = {
    register: vi.fn(async (name, spec, options) => {
      calls.push({ type: "register", name, spec, ...(options?.contractSlots ? { contractSlots: options.contractSlots } : {}) });
    }),
    unregister: vi.fn(async (name) => {
      calls.push({ type: "unregister", name });
    }),
  };
  return { client, calls };
}

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "example.local-agent",
    version: "1.2.3",
    name: "Example Local Agent",
    description: "A test local harness",
    agent: {
      name: "example-agent",
      harnessName: "example-harness",
      version: "1.2.3",
      trustTier: "in-process-trusted",
      entrypoint: { program: "node", args: ["./dist/index.js"] },
      protocol: { id: "duya.agent.v1" },
      requires: {
        models: ["default"],
        resources: [{ resource: "fs", actions: ["read"], reason: "Inspect workspace" }],
      },
    },
    ...overrides,
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("inspectHarnessInstallCandidate", () => {
  it("inspects a valid local harness artifact", () => {
    const artifactDir = writeArtifact(
      path.join(makeTempDir("lh-valid-"), "plugin"),
      baseManifest({
        contributes: {
          workerHarnesses: [{ name: "example-worker", entry: "./dist/worker.js" }],
        },
      }),
      {
        "dist/index.js": "export default 1;\n",
        "dist/worker.js": "export default 2;\n",
      },
    );

    const inspection = inspectHarnessInstallCandidate(artifactDir);
    expect(inspection).toMatchObject({
      id: "example.local-agent",
      name: "Example Local Agent",
      version: "1.2.3",
      description: "A test local harness",
      harnessName: "example-harness",
      protocolId: "duya.agent.v1",
      trustTier: "in-process-trusted",
      entrypoint: { program: "node", args: ["./dist/index.js"] },
      requires: {
        models: ["default"],
        resources: [{ resource: "fs", actions: ["read"], reason: "Inspect workspace" }],
      },
      workerCount: 1,
      sourceDir: path.resolve(artifactDir),
    });
    expect(inspection.integrity).toMatch(/^sha256-/);
    expect(inspection.approval).toBe(`example.local-agent@${inspection.integrity}`);
  });

  it("rejects a directory without duya-plugin.json", () => {
    const dir = makeTempDir("lh-missing-");
    expect(() => inspectHarnessInstallCandidate(dir)).toThrow(/duya-plugin\.json/);
  });

  it("rejects unsupported trust tiers", () => {
    const artifactDir = writeArtifact(
      path.join(makeTempDir("lh-trust-"), "plugin"),
      baseManifest({
        agent: {
          name: "example-agent",
          version: "1.0.0",
          trustTier: "sandbox-iframe",
          entrypoint: { program: "node", args: ["./dist/index.js"] },
          protocol: { id: "duya.agent.v1" },
        },
      }),
    );
    expect(() => inspectHarnessInstallCandidate(artifactDir)).toThrow(/supported trust tier/i);
  });

  it("rejects non-node entrypoints", () => {
    const artifactDir = writeArtifact(
      path.join(makeTempDir("lh-program-"), "plugin"),
      baseManifest({
        agent: {
          name: "example-agent",
          version: "1.0.0",
          trustTier: "in-process-trusted",
          entrypoint: { program: "python3", args: ["./dist/index.py"] },
          protocol: { id: "duya.agent.v1" },
        },
      }),
      { "dist/index.py": "print('hi')\n" },
    );
    expect(() => inspectHarnessInstallCandidate(artifactDir)).toThrow(/Node Harness/i);
  });

  it("rejects escaping entrypoints", () => {
    const root = makeTempDir("lh-escape-");
    writeFileSync(path.join(root, "outside.js"), "export {};\n");
    const artifactDir = writeArtifact(
      path.join(root, "plugin"),
      baseManifest({
        agent: {
          name: "example-agent",
          version: "1.0.0",
          trustTier: "in-process-trusted",
          entrypoint: { program: "node", args: ["../outside.js"] },
          protocol: { id: "duya.agent.v1" },
        },
      }),
      {},
    );
    expect(() => inspectHarnessInstallCandidate(artifactDir)).toThrow(/contained entrypoint/i);

    const symlinkDir = path.join(root, "symlink-plugin");
    writeArtifact(
      symlinkDir,
      baseManifest(),
      {},
    );
    mkdirSync(path.join(symlinkDir, "dist"), { recursive: true });
    symlinkSync(path.join(root, "outside.js"), path.join(symlinkDir, "dist/index.js"));
    expect(() => inspectHarnessInstallCandidate(symlinkDir)).toThrow(/regular files and directories/i);
  });
});

describe("installLocalHarness, setLocalHarnessEnabled, uninstallLocalHarness", () => {
  it("rejects changed code between review and installation", async () => {
    const dataDir = makeTempDir("lh-data-");
    const sourceDir = writeArtifact(path.join(makeTempDir("lh-src-"), "plugin"), baseManifest());
    const { integrity } = inspectHarnessInstallCandidate(sourceDir);
    writeFileSync(path.join(sourceDir, "dist/index.js"), "export const changed = true;");
    await expect(installLocalHarness({ dataDir, sourceDir, trust: true, approvedIntegrity: integrity }))
      .rejects.toThrow(/changed after review/);
  });

  it("requires explicit trust approval before installing", async () => {
    const dataDir = makeTempDir("lh-data-");
    const artifactDir = writeArtifact(path.join(makeTempDir("lh-src-"), "plugin"), baseManifest());
    await expect(
      installLocalHarness({ dataDir, sourceDir: artifactDir, trust: false }),
    ).rejects.toThrow(/trust/i);
  });

  it("installs with nodeProgram, nodeEnv, contractSlots, and updates plugins.json safely", async () => {
    const dataDir = makeTempDir("lh-data-");
    const bundledDir = makeTempDir("lh-bundled-");
    writeArtifact(path.join(bundledDir, "provider"), {
      schemaVersion: 1,
      id: "bundled.provider",
      version: "1.0.0",
      agent: {
        name: "provider-agent",
        harnessName: "provider-harness",
        version: "1.0.0",
        trustTier: "in-process-trusted",
        entrypoint: { program: "node", args: ["./dist/index.js"] },
        protocol: { id: "duya.agent.v1" },
      },
      contracts: {
        provides: [{ kind: "harness", id: "duya.memory/v1", harnessName: "provider-harness", trustTier: "in-process-trusted" }],
      },
    });
    writeFileSync(
      path.join(dataDir, "plugins.json"),
      JSON.stringify({
        unknownPref: "keep-me",
        enabled: ["bundled.provider"],
        disabled: ["example.local-agent"],
      }, null, 2),
    );
    const artifactDir = writeArtifact(
      path.join(makeTempDir("lh-src-"), "plugin"),
      baseManifest({
        contracts: {
          consumes: [{ slot: "memory", capability: "duya.memory/v1", kind: "harness" }],
        },
        contributes: {
          workerHarnesses: [{ name: "example-worker", entry: "./dist/worker.js" }],
        },
      }),
      {
        "dist/index.js": "export {};\n",
        "dist/worker.js": "export {};\n",
      },
    );
    const { client, calls } = makeFakeClient();

    const result = await installLocalHarness({
      dataDir,
      bundledPluginDirs: [bundledDir],
      sourceDir: artifactDir,
      trust: true,
      client,
      nodeProgram: "/custom/electron",
      nodeEnv: { ELECTRON_RUN_AS_NODE: "1" },
    });

    expect(result.id).toBe("example.local-agent");
    expect(result.version).toBe("1.2.3");
    expect(result.harnessName).toBe("example-harness");
    expect(result.integrity).toMatch(/^sha256-/);
    expect(result.enabled).toBe(true);
    expect(result.message).toBe(`Installed example.local-agent 1.2.3 (${result.integrity}).`);
    expect(result.registered).toContain("example-harness");
    expect(result.registered).toContain("example-worker");

    const agentCall = calls.find(call => call.type === "register" && call.name === "example-harness");
    expect(agentCall && agentCall.type === "register").toBe(true);
    if (agentCall && agentCall.type === "register") {
      expect(agentCall.spec.program).toBe("/custom/electron");
      expect(agentCall.spec.env.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(agentCall.contractSlots).toMatchObject({
        memory: {
          capability: "duya.memory/v1",
          provider_plugin_id: "bundled.provider",
        },
      });
    }

    const workerCall = calls.find(call => call.type === "register" && call.name === "example-worker");
    expect(workerCall && workerCall.type === "register").toBe(true);
    if (workerCall && workerCall.type === "register") {
      expect(workerCall.spec.program).toBe("/custom/electron");
      expect(workerCall.spec.env.ELECTRON_RUN_AS_NODE).toBe("1");
    }

    const saved = JSON.parse(readFileSync(path.join(dataDir, "plugins.json"), "utf8")) as Record<string, unknown>;
    expect(saved.unknownPref).toBe("keep-me");
    expect(saved.disabled).toEqual([]);
    expect(saved.enabled).toEqual(["bundled.provider", "example.local-agent"]);
    expect(saved.trusted).toEqual([`example.local-agent@${result.integrity}`]);
  });

  it("disables and re-enables a local harness while live-syncing the Kernel", async () => {
    const dataDir = makeTempDir("lh-data-");
    const artifactDir = writeArtifact(path.join(makeTempDir("lh-src-"), "plugin"), baseManifest());
    await installLocalHarness({ dataDir, sourceDir: artifactDir, trust: true });

    const disableClient = makeFakeClient();
    const disabled = await setLocalHarnessEnabled({
      dataDir,
      id: "example.local-agent",
      enabled: false,
      client: disableClient.client,
    });
    expect(disabled.message).toBe("Disabled example.local-agent.");
    expect(disabled.enabled).toBe(false);
    expect(disabled.unregistered).toEqual(["example-harness"]);

    const enableClient = makeFakeClient();
    const enabled = await setLocalHarnessEnabled({
      dataDir,
      id: "example.local-agent",
      enabled: true,
      client: enableClient.client,
      nodeProgram: "/custom/node",
      nodeEnv: { ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(enabled.message).toBe("Enabled example.local-agent.");
    expect(enabled.enabled).toBe(true);
    expect(enabled.registered).toEqual(["example-harness"]);
  });

  it("uninstalls the harness directory, revokes trust, and unregisters templates", async () => {
    const dataDir = makeTempDir("lh-data-");
    const artifactDir = writeArtifact(path.join(makeTempDir("lh-src-"), "plugin"), baseManifest());
    await installLocalHarness({ dataDir, sourceDir: artifactDir, trust: true });

    const { client, calls } = makeFakeClient();
    const result = await uninstallLocalHarness({
      dataDir,
      id: "example.local-agent",
      client,
    });

    expect(result.message).toBe("Uninstalled example.local-agent.");
    expect(result.unregistered).toEqual(["example-harness"]);
    expect(calls).toEqual([{ type: "unregister", name: "example-harness" }]);
    const dest = path.join(dataDir, "plugins", localHarnessDirectoryName("example.local-agent"));
    expect(() => readFileSync(path.join(dest, "duya-plugin.json"))).toThrow();
    const saved = JSON.parse(readFileSync(path.join(dataDir, "plugins.json"), "utf8")) as Record<string, unknown>;
    expect(saved.trusted).toEqual([]);
  });
});

describe("syncLocalHarnessesToKernel", () => {
  it("registers active agents and workers and unregisters stale template names", async () => {
    const dataDir = makeTempDir("lh-data-");
    const artifactDir = writeArtifact(
      path.join(makeTempDir("lh-src-"), "plugin"),
      baseManifest({
        contributes: {
          workerHarnesses: [{ name: "example-worker", entry: "./dist/worker.js" }],
        },
      }),
      {
        "dist/index.js": "export {};\n",
        "dist/worker.js": "export {};\n",
      },
    );
    await installLocalHarness({ dataDir, sourceDir: artifactDir, trust: true });

    const { client, calls } = makeFakeClient();
    const result = await syncLocalHarnessesToKernel({
      client,
      dataDir,
      nodeProgram: "/custom/node",
      nodeEnv: { ELECTRON_RUN_AS_NODE: "1" },
      previousTemplateNames: new Set(["example-harness", "stale-harness"]),
    });

    expect(result.registered).toEqual(["example-harness", "example-worker"]);
    expect(result.unregistered).toEqual(["stale-harness"]);
    expect(result.defaultHarnessName).toBe("example-harness");
    expect(calls.some(call => call.type === "unregister" && call.name === "stale-harness")).toBe(true);
    expect(calls.some(call => call.type === "unregister" && call.name === "example-harness")).toBe(false);
  });
});
