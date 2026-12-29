import { MessageChannel } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import { bindPermissionedKernelBridge } from "./permissioned-kernel-bridge.js";

it("uses the registered Agent codec for owned sessions and rejects unowned sessions", async () => {
  const { port1, port2 } = new MessageChannel();
  const values = new Map<string, string>();
  const spawn = vi.fn(async () => ({ actor_id: "owned", status: "CREATED" }));
  const entries = vi.fn(async () => ({ entries: [{ entry_seq: 1, kind: "fixture.record", data: { reading: 42 } }] }));
  const send = vi.fn(async () => ({ seq: 2 }));
  const close = bindPermissionedKernelBridge(port1 as unknown as MessagePort, {
    kernel: { actors: { spawn, entries }, channels: { send } } as unknown as KernelClient,
    endpoint: "local-fixture",
    pluginId: "example.fixture",
    sessionTemplate: "fixture",
    permissions: { scopes: ["session:own", "agent:run"] },
    storage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } },
    codec: {
      encodeInput: text => ({ action: "record", value: text }),
      projectEntries: records => records.map(record => record.data),
    },
  });
  let id = 0;
  function call(method: string, params: object = {}) {
    return new Promise<Record<string, unknown>>(resolve => {
      port2.once("message", resolve);
      port2.postMessage({ id: ++id, method, params });
    });
  }
  try {
    expect(await call("session.create")).toMatchObject({ value: { id: "owned" } });
    expect(await call("session.entries", { id: "owned" })).toMatchObject({ value: { entries: [{ reading: 42 }], next: 1 } });
    expect(await call("agent.run", { id: "owned", text: "test value" })).toMatchObject({ value: { seq: 2 } });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      actor_id: "owned",
      payload: { action: "record", value: "test value" },
      priority: "normal",
      correlation_id: null,
    }));
    expect(await call("session.entries", { id: "foreign" })).toMatchObject({ error: "Session is unavailable" });
    expect(entries).toHaveBeenCalledOnce();
  } finally {
    close();
    port2.close();
  }
});
