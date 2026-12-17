import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectClient } from "@duya-ai/client-sdk";
import { ensureKernelDaemon, type KernelDaemonHandle } from "./daemon.js";
import {
  DESKTOP_PROVIDER_PREFIX,
  ensureDesktopProvider,
  resolveDesktopProviderBinary,
  type DesktopProviderHandle,
} from "./desktop-provider.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Writes a tiny ESM harness script that reads a JSON command message from its
 * inbox, runs a single `connectHarness()` invocation, commits & parks, and exits.
 */
function writeFaultHarnessScript(dir: string): string {
  const scriptPath = join(dir, "live-fault-harness.mjs");
  const sdkUrl = new URL("../../../../sdk/typescript/packages/harness-sdk/index.mjs", import.meta.url).href;
  writeFileSync(
    scriptPath,
    `import { connectHarness } from ${JSON.stringify(sdkUrl)};

const conn = await connectHarness();
try {
  const boot = await conn.bootstrap();
  let cpSeq = boot.checkpoint?.cp_seq ?? 0;
  const msg = await conn.receive({ timeoutMs: 5000 });
  if (msg) {
    const { resource, action, args, idempotencyKey, sideEffect, abortAfterMs, onTrap, tryReplay } = msg.payload;
    const controller = new AbortController();
    if (typeof abortAfterMs === "number") {
      setTimeout(() => controller.abort("test_abort"), abortAfterMs);
    }
    let outcome = null;
    let errorCode = null;
    try {
      outcome = await conn.invoke(resource, action, args, {
        idempotencyKey,
        sideEffect,
        signal: controller.signal,
        onTrap: onTrap ?? "wait",
      });
    } catch (err) {
      errorCode = err?.code ?? String(err);
    }
    const events = [];
    if (tryReplay) {
      let replay;
      try {
        const reply = await conn.invoke(resource, action, args, { idempotencyKey, sideEffect });
        replay = reply.effect_status;
      } catch (error) {
        replay = error?.code ?? String(error);
      }
      events.push({ event_type: "desktop.fault-test.finished", payload: { errorCode, replay } });
    }
    const c = await conn.commit({
      expectedCheckpointSeq: cpSeq,
      controlState: { outcome, errorCode },
      events,
      ackedSeqs: [msg.seq],
    });
    cpSeq = c.cp_seq;
  }
  await conn.park({ expectedCheckpointSeq: cpSeq, ackedSeqs: [] });
} finally {
  await conn.close();
}
`,
    "utf8",
  );
  return scriptPath;
}

async function waitForActorParkedOrSettled(
  client: Awaited<ReturnType<typeof connectClient>>,
  actorId: string,
  expectedKey: string,
  timeoutMs = 8000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { effects } = await client.effects.list(actorId);
    const hit = effects.find((e) => e.idempotency_key === expectedKey);
    if (hit && hit.status !== "INTENT") {
      return hit;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for effect ${expectedKey} on actor ${actorId}`);
}

/** Witness the actual Unix provider request before killing the isolated Mock provider. */
async function forwardWithInvocationWitness(path: string, upstreamPath: string) {
  let semanticCount = 0;
  const first = Promise.withResolvers<void>();
  const peers = new Set<Socket>();
  const server = createServer(downstream => {
    peers.add(downstream);
    downstream.once("close", () => peers.delete(downstream));
    downstream.once("error", () => downstream.destroy());
    let pending = "";
    // These test calls are a single small JSON request frame.
    downstream.on("data", function request(chunk) {
      pending += chunk.toString("utf8");
      if (pending.length > 16_384) { downstream.destroy(); return; }
      const newline = pending.indexOf("\n");
      if (newline < 0) return;
      downstream.off("data", request);
      let frame: { op?: string; payload?: { resource?: string } };
      try { frame = JSON.parse(pending.slice(0, newline)); }
      catch { downstream.destroy(); return; }
      if (frame.op === "provider.invoke" && frame.payload?.resource === "/ext/desktop/semantic") {
        semanticCount += 1;
      }
      const upstream = createConnection(upstreamPath);
      peers.add(upstream);
      upstream.once("close", () => peers.delete(upstream));
      upstream.once("error", () => downstream.end());
      downstream.once("close", () => upstream.destroy());
      upstream.once("connect", () => {
        upstream.write(pending, () => {
          if (semanticCount === 1) first.resolve();
        });
        downstream.pipe(upstream);
        upstream.pipe(downstream);
      });
    });
  });
  server.listen(path);
  await once(server, "listening");
  cleanups.push(() => new Promise<void>(resolve => {
    for (const peer of peers) peer.destroy();
    server.close(() => resolve());
  }));
  return { firstInvocation: first.promise, count: () => semanticCount };
}

async function withDeadline<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 6000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

const providerBin = resolveDesktopProviderBinary();
const hasProviderBin = existsSync(providerBin);

describe.skipIf(!hasProviderBin)("Desktop provider lifecycle & real duya-kerneld fault-injection", () => {
  async function setupStack(extraArgs: string[] = []) {
    const root = makeTempDir("duya-live-kernel-e2e-");
    const dataDir = join(root, "kernel-data");
    const harnessScript = writeFaultHarnessScript(root);

    const daemon: KernelDaemonHandle = await ensureKernelDaemon({
      dataDir,
      ephemeral: true,
      durability: "normal",
      sandbox: "disabled",
      startupTimeoutMs: 8000,
    });
    cleanups.push(() => daemon.stop());

    const client = await connectClient(daemon.socketPath);
    cleanups.push(async () => client.close());

    const provider: DesktopProviderHandle = await ensureDesktopProvider({
      client,
      dataDir,
      backend: "mock",
      extraArgs,
    });
    cleanups.push(() => provider.stop());

    await client.harnesses.register("live-fault-test", {
      type: "command",
      program: process.execPath,
      args: [harnessScript],
      cwd: root,
      env: {},
    });

    const spawned = await client.actors.spawn({
      harness_spec: { type: "template", name: "live-fault-test" },
      grants: [
        {
          resource_pattern: "/ext/desktop/*",
          actions: ["*"],
          policy: "allow",
          constraints: {
            path_prefixes: null,
            allowed_hosts: null,
            allowed_methods: null,
            allowed_programs: null,
            allowed_harnesses: null,
            max_timeout_ms: null,
            max_bytes: null,
            allowed_secrets: null,
            extra: {},
          },
          expires_at_ms: null,
        },
        {
          resource_pattern: "/ext/desktop/sensitive",
          actions: ["execute"],
          policy: "ask",
          constraints: {
            path_prefixes: null,
            allowed_hosts: null,
            allowed_methods: null,
            allowed_programs: null,
            allowed_harnesses: null,
            max_timeout_ms: null,
            max_bytes: null,
            allowed_secrets: null,
            extra: {},
          },
          expires_at_ms: null,
        },
      ],
      idempotency_key: `spawn_${Date.now()}_${Math.random()}`,
    });

    return { client, provider, actorId: spawned.actor_id, dataDir };
  }

  it("mounts /ext/desktop/*, executes observe, and unmounts + reclaims child cleanly on stop", async () => {
    const { client, provider, actorId } = await setupStack();
    const { resources } = await client.resources.list(DESKTOP_PROVIDER_PREFIX);
    expect(resources.some((r) => r.resource === "/ext/desktop/observe" && !r.side_effect)).toBe(true);
    expect(resources.some((r) => r.resource === "/ext/desktop/sensitive" && r.side_effect)).toBe(true);
    expect(resources.some((r) => r.resource === "/ext/desktop/hud" && r.side_effect)).toBe(true);

    // Invoke read-only observe through real duya-kerneld -> duya-live-desktopd.
    await client.channels.send({
      actor_id: actorId,
      priority: "normal",
      idempotency_key: "msg_obs_1",
      payload: {
        resource: "/ext/desktop/observe",
        action: "snapshot",
        args: { include_ui_tree: true, include_jpeg_base64: false },
        idempotencyKey: "eff_obs_1",
        sideEffect: false,
      },
    });

    const eff = await waitForActorParkedOrSettled(client, actorId, "eff_obs_1");
    expect(eff.status).toBe("SETTLED");

    const sockPath = provider.socketPath;
    await provider.stop();
    expect(existsSync(sockPath)).toBe(false);
    const afterStop = await client.resources.list(DESKTOP_PROVIDER_PREFIX);
    expect(afterStop.resources).toHaveLength(0);
  });

  it("records SETTLED, UNKNOWN and AWAITING_TRAP for provider receipts and cancellation", async () => {
    // Case A & E: Settled session acquire + semantic click, and AwaitingTrap on /ext/desktop/sensitive
    {
      const { client, actorId } = await setupStack();
      await client.channels.send({
        actor_id: actorId,
        priority: "normal",
        idempotency_key: "msg_acq",
        payload: {
          resource: "/ext/desktop/session",
          action: "acquire",
          args: {
            ttl_ms: 30_000,
            scope: {
              allowed_app_ids: ["org.example.MockApp"],
              allowed_regions: [{ x: 0, y: 0, w: 500, h: 500 }],
              allow_unverified_targets: false,
            },
          },
          idempotencyKey: "eff_acq_1",
          sideEffect: true,
        },
      });
      const acqEff = await waitForActorParkedOrSettled(client, actorId, "eff_acq_1");
      expect(acqEff.status).toBe("SETTLED");
      const lease = acqEff.result as { session_id: string; control_gen: number };

      await client.channels.send({
        actor_id: actorId,
        priority: "normal",
        idempotency_key: "msg_sem_ok",
        payload: {
          resource: "/ext/desktop/semantic",
          action: "execute",
          args: {
            fence: {
              session_id: lease.session_id,
              expected_control_gen: lease.control_gen,
            },
            action: "click",
            target_element_id: "btn_ok",
          },
          idempotencyKey: "eff_sem_ok_1",
          sideEffect: true,
        },
      });
      const semEff = await waitForActorParkedOrSettled(client, actorId, "eff_sem_ok_1");
      expect(semEff.status).toBe("SETTLED");

      await client.channels.send({
        actor_id: actorId,
        priority: "normal",
        idempotency_key: "msg_sens",
        payload: {
          resource: "/ext/desktop/sensitive",
          action: "execute",
          args: {
            fence: {
              session_id: lease.session_id,
              expected_control_gen: lease.control_gen,
            },
            action: "click",
            target_element_id: "txt_password",
          },
          idempotencyKey: "eff_sens_1",
          sideEffect: true,
          onTrap: "return_pending",
        },
      });
      const sensEff = await waitForActorParkedOrSettled(client, actorId, "eff_sens_1");
      expect(sensEff.status).toBe("AWAITING_TRAP");
    }

    // Case B: Provider fails after emitting real input with EffectUnknown -> Kernel records UNKNOWN
    {
      const { client, actorId } = await setupStack(["--mock-fault-mode", "fail-after-input"]);
      await client.channels.send({
        actor_id: actorId,
        priority: "normal",
        idempotency_key: "msg_acq_b",
        payload: {
          resource: "/ext/desktop/session",
          action: "acquire",
          args: {
            scope: {
              allowed_app_ids: ["org.example.MockApp"],
              allowed_regions: [{ x: 0, y: 0, w: 500, h: 500 }],
              allow_unverified_targets: false,
            },
          },
          idempotencyKey: "eff_acq_b",
          sideEffect: true,
        },
      });
      const acq = await waitForActorParkedOrSettled(client, actorId, "eff_acq_b");
      const lease = acq.result as { session_id: string; control_gen: number };

      await client.channels.send({
        actor_id: actorId,
        priority: "normal",
        idempotency_key: "msg_fail_after",
        payload: {
          resource: "/ext/desktop/semantic",
          action: "execute",
          args: {
            fence: { session_id: lease.session_id, expected_control_gen: lease.control_gen },
            action: "click",
            target_element_id: "btn_ok",
          },
          idempotencyKey: "eff_fail_after_1",
          sideEffect: true,
        },
      });
      const eff = await waitForActorParkedOrSettled(client, actorId, "eff_fail_after_1");
      expect(eff.status).toBe("UNKNOWN");
    }

    // Case C: AbortController cancel during side_effect=true -> Kernel records UNKNOWN regardless
    // of provider committed_input_count (verified empirical behavior of kernel-host/src/host.rs:1273-1277).
    {
      const { client, actorId } = await setupStack(["--mock-fault-mode", "delay-ms=4000"]);
      await client.channels.send({
        actor_id: actorId,
        priority: "normal",
        idempotency_key: "msg_acq_c",
        payload: {
          resource: "/ext/desktop/session",
          action: "acquire",
          args: {
            scope: {
              allowed_app_ids: ["org.example.MockApp"],
              allowed_regions: [{ x: 0, y: 0, w: 500, h: 500 }],
              allow_unverified_targets: false,
            },
          },
          idempotencyKey: "eff_acq_c",
          sideEffect: true,
        },
      });
      const acq = await waitForActorParkedOrSettled(client, actorId, "eff_acq_c");
      const lease = acq.result as { session_id: string; control_gen: number };

      await client.channels.send({
        actor_id: actorId,
        priority: "normal",
        idempotency_key: "msg_cancel",
        payload: {
          resource: "/ext/desktop/semantic",
          action: "execute",
          args: {
            fence: { session_id: lease.session_id, expected_control_gen: lease.control_gen },
            action: "click",
            target_element_id: "btn_ok",
          },
          idempotencyKey: "eff_cancel_1",
          sideEffect: true,
          abortAfterMs: 120,
        },
      });
      const eff = await waitForActorParkedOrSettled(client, actorId, "eff_cancel_1");
      expect(eff.status).toBe("UNKNOWN");
    }

  });

  it("records a known FAILED effect when no provider socket can receive the request", async () => {
    const { client, actorId, provider, dataDir } = await setupStack();
    await client.resources.unregisterProvider(DESKTOP_PROVIDER_PREFIX);
    const missingSocket = join(dataDir, "missing-provider-for-test.sock");
    expect(existsSync(missingSocket)).toBe(false);
    await client.resources.registerProvider({
      prefix: DESKTOP_PROVIDER_PREFIX,
      endpoint: { type: "unix_socket", path: missingSocket },
      descriptors: provider.descriptors,
    });
    await client.channels.send({
      actor_id: actorId,
      priority: "normal",
      idempotency_key: "msg_no_socket",
      payload: {
        resource: "/ext/desktop/session",
        action: "acquire",
        args: { scope: { allowed_app_ids: ["org.example.MockApp"], allowed_regions: [{ x: 0, y: 0, w: 500, h: 500 }], allow_unverified_targets: false } },
        idempotencyKey: "eff_no_socket",
        sideEffect: true,
      },
    });
    const effect = await waitForActorParkedOrSettled(client, actorId, "eff_no_socket");
    expect(effect.status).toBe("FAILED");
    expect(effect.error?.code).toBe("DRIVER_ERROR");
  });

  it("keeps a dispatched mutation UNKNOWN after EOF and does not forward its replay", async () => {
    const { client, provider, actorId, dataDir } = await setupStack(["--mock-fault-mode", "delay-ms=4000"]);
    const witnessPath = join(dataDir, "receipt-test-proxy.sock");
    const witness = await forwardWithInvocationWitness(witnessPath, provider.socketPath);
    await client.resources.unregisterProvider(DESKTOP_PROVIDER_PREFIX);
    await client.resources.registerProvider({
      prefix: DESKTOP_PROVIDER_PREFIX,
      endpoint: { type: "unix_socket", path: witnessPath },
      descriptors: provider.descriptors,
    });
    await client.channels.send({
      actor_id: actorId,
      priority: "normal",
      idempotency_key: "msg_acq_d",
      payload: {
        resource: "/ext/desktop/session",
        action: "acquire",
        args: {
          scope: {
            allowed_app_ids: ["org.example.MockApp"],
            allowed_regions: [{ x: 0, y: 0, w: 500, h: 500 }],
            allow_unverified_targets: false,
          },
        },
        idempotencyKey: "eff_acq_d",
        sideEffect: true,
      },
    });
    const acq = await waitForActorParkedOrSettled(client, actorId, "eff_acq_d");
    expect(acq.status).toBe("SETTLED");
    const lease = acq.result as { session_id: string; control_gen: number };
    const outcome = Promise.withResolvers<unknown>();
    const watch = await client.journal.watch({
      actor_id: actorId, from_seq: 0, include_ephemeral: false, include_children: false,
    }, {
      onEvent: event => {
        if (event.event_type === "desktop.fault-test.finished") outcome.resolve(event.payload);
      },
    });
    cleanups.push(async () => { await watch.close(); });
    await client.channels.send({
      actor_id: actorId,
      priority: "normal",
      idempotency_key: "msg_kill",
      payload: {
        resource: "/ext/desktop/semantic",
        action: "execute",
        args: {
          fence: { session_id: lease.session_id, expected_control_gen: lease.control_gen },
          action: "click",
          target_element_id: "btn_ok",
        },
        idempotencyKey: "eff_kill_1",
        sideEffect: true,
        tryReplay: true,
      },
    });
    await withDeadline(witness.firstInvocation, "forwarded semantic invocation");
    provider.killForTest();
    const reply = await withDeadline(outcome.promise, "kernel replay outcome");
    expect(reply).toEqual({ errorCode: "EFFECT_UNKNOWN", replay: "EFFECT_UNKNOWN" });
    const effect = await waitForActorParkedOrSettled(client, actorId, "eff_kill_1");
    expect(effect.status).toBe("UNKNOWN");
    expect(witness.count()).toBe(1);
  });
});
