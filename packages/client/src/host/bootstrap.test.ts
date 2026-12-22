import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KernelClient } from "@duya-ai/client-sdk";
import type { McpHostHandle } from "./mcp.js";
import type { ModelProvidersHandle } from "./providers.js";

const mocks = vi.hoisted(() => ({
  ensureKernelDaemon: vi.fn(),
  connectClient: vi.fn(),
  startOwnedMcp: vi.fn(),
  hasProtectedMcpOwner: vi.fn(),
  acquireMcpExecutionLease: vi.fn(),
  ensureModelProviders: vi.fn(),
  mountPersistedModelProfile: vi.fn(),
}));

vi.mock("./daemon.js", () => ({
  ensureKernelDaemon: mocks.ensureKernelDaemon,
}));
vi.mock("@duya-ai/client-sdk", () => ({
  connectClient: mocks.connectClient,
}));
vi.mock("./mcp-owner.js", () => ({
  startOwnedMcp: mocks.startOwnedMcp,
  hasProtectedMcpOwner: mocks.hasProtectedMcpOwner,
}));
vi.mock("./mcp-execution-lease.js", () => ({
  acquireMcpExecutionLease: mocks.acquireMcpExecutionLease,
}));
vi.mock("./providers.js", () => ({
  ensureModelProviders: mocks.ensureModelProviders,
  mountPersistedModelProfile: mocks.mountPersistedModelProfile,
}));

import { ensureLocalHost, type HarnessCommandRegistration } from "./bootstrap.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHarness(name: string, program = "node", env: Record<string, string> = {}): HarnessCommandRegistration {
  return {
    name,
    spec: { type: "command", program, args: [`${name}.js`], cwd: null, env },
  };
}

describe("ensureLocalHost parallel startup", () => {
  let stopDaemon: ReturnType<typeof vi.fn>;
  let closeClient: ReturnType<typeof vi.fn>;
  let registerHarness: ReturnType<typeof vi.fn>;
  let releaseLease: ReturnType<typeof vi.fn>;
  let stopMcp: ReturnType<typeof vi.fn>;
  let stopProviders: ReturnType<typeof vi.fn>;
  let mcpHandle: McpHostHandle;
  let providersHandle: ModelProvidersHandle;

  beforeEach(() => {
    vi.clearAllMocks();
    stopDaemon = vi.fn().mockResolvedValue(undefined);
    closeClient = vi.fn();
    registerHarness = vi.fn().mockResolvedValue(undefined);
    releaseLease = vi.fn();
    stopMcp = vi.fn().mockResolvedValue(undefined);
    stopProviders = vi.fn().mockResolvedValue(undefined);

    mcpHandle = {
      stop: stopMcp,
      replaceSource: vi.fn().mockResolvedValue(undefined),
      mountController: { getMountedPrefixes: () => new Set<string>() },
    } as unknown as McpHostHandle;
    providersHandle = {
      prefix: "/models/",
      socketPath: "/tmp/model-provider.sock",
      stop: stopProviders,
    };

    mocks.ensureKernelDaemon.mockResolvedValue({
      socketPath: "/tmp/kernel.sock",
      stop: stopDaemon,
    });
    mocks.connectClient.mockResolvedValue({
      harnesses: { register: registerHarness },
      close: closeClient,
    } as unknown as KernelClient);
    mocks.acquireMcpExecutionLease.mockReturnValue(releaseLease);
    mocks.hasProtectedMcpOwner.mockResolvedValue(false);
    mocks.startOwnedMcp.mockResolvedValue(mcpHandle);
    mocks.ensureModelProviders.mockResolvedValue(providersHandle);
  });

  it("runs MCP startup, model providers, and harness registrations concurrently before reconciling infrastructure", async () => {
    const mcpDeferred = deferred<McpHostHandle | null>();
    const providersDeferred = deferred<ModelProvidersHandle>();
    const h1Deferred = deferred<void>();
    const h2Deferred = deferred<void>();
    const events: string[] = [];

    mocks.startOwnedMcp.mockImplementation(() => {
      events.push("start:mcp");
      return mcpDeferred.promise;
    });
    mocks.ensureModelProviders.mockImplementation(() => {
      events.push("start:providers");
      return providersDeferred.promise;
    });
    registerHarness.mockImplementation((name: string) => {
      events.push(`start:harness:${name}`);
      return name === "alpha" ? h1Deferred.promise : h2Deferred.promise;
    });

    const hostPromise = ensureLocalHost({
      dataDir: "/tmp/duya-test",
      enableMcp: true,
      profiles: [],
      harnesses: [
        makeHarness("alpha", process.execPath),
        makeHarness("beta", "custom-bin", { FOO: "bar" }),
      ],
      infrastructure: {
        activePluginIds: ["infra:one"],
        factories: new Map([
          [
            "infra:one",
            async () => {
              events.push("start:infra");
              return { close: async () => {} };
            },
          ],
        ]),
      },
    });

    // Wait a macrotask so connectClient resolves and all parallel tasks kick off.
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual([
      "start:mcp",
      "start:providers",
      "start:harness:alpha",
      "start:harness:beta",
    ]);

    // Resolve harnesses out of order; infrastructure must wait for all three phases.
    h2Deferred.resolve();
    mcpDeferred.resolve(mcpHandle);
    h1Deferred.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(events).not.toContain("start:infra");

    providersDeferred.resolve(providersHandle);
    const host = await hostPromise;

    expect(events[events.length - 1]).toBe("start:infra");
    expect(host.registeredHarnesses).toEqual(["alpha", "beta"]);
    expect(host.defaultHarnessName).toBe("alpha");
    expect(registerHarness).toHaveBeenCalledWith(
      "alpha",
      expect.objectContaining({
        env: expect.objectContaining({ DUYA_HARNESS_WARM_POOL: "1" }),
      }),
      undefined,
    );
    expect(registerHarness).toHaveBeenCalledWith(
      "beta",
      expect.objectContaining({
        env: { FOO: "bar" },
      }),
      undefined,
    );
  });

  it("cleans up succeeded handles when one concurrent startup task fails", async () => {
    const providerError = new Error("provider boom");
    mocks.ensureModelProviders.mockRejectedValue(providerError);

    await expect(
      ensureLocalHost({
        dataDir: "/tmp/duya-test",
        allowStdioMcp: false,
        ephemeral: true,
        profiles: [],
        harnesses: [makeHarness("alpha")],
      }),
    ).rejects.toBe(providerError);

    expect(stopMcp).toHaveBeenCalledTimes(1);
    expect(stopProviders).not.toHaveBeenCalled();
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(closeClient).toHaveBeenCalledTimes(1);
    expect(stopDaemon).toHaveBeenCalledTimes(1);
  });

  it("aggregates multiple startup/cleanup failures and stops ephemeral providers when MCP fails", async () => {
    const mcpError = new Error("mcp boom");
    const harnessError = new Error("harness boom");
    const providerStopError = new Error("provider stop boom");
    mocks.startOwnedMcp.mockRejectedValue(mcpError);
    registerHarness.mockRejectedValue(harnessError);
    stopProviders.mockRejectedValue(providerStopError);

    let caught: unknown;
    try {
      await ensureLocalHost({
        dataDir: "/tmp/duya-test",
        allowStdioMcp: false,
        ephemeral: true,
        profiles: [],
        harnesses: [makeHarness("alpha")],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([
      mcpError,
      harnessError,
      providerStopError,
    ]);
    expect(stopProviders).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(closeClient).toHaveBeenCalledTimes(1);
    expect(stopDaemon).toHaveBeenCalledTimes(1);
  });

  it("retries protected MCP startup with exponential backoff starting at 5ms", async () => {
    vi.useFakeTimers();
    const delays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return origSetTimeout(fn, ms);
    }) as typeof setTimeout);

    try {
      let calls = 0;
      mocks.startOwnedMcp.mockImplementation(async () => {
        calls++;
        return calls >= 6 ? mcpHandle : null;
      });

      const hostPromise = ensureLocalHost({
        dataDir: "/tmp/duya-test",
        allowStdioMcp: false,
        profiles: [],
      });

      await vi.runAllTimersAsync();
      await hostPromise;

      expect(delays).toEqual([5, 10, 20, 40, 45]);
      expect(calls).toBe(6);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
