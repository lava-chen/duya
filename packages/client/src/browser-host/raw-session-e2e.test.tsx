/** @vitest-environment jsdom */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connectWsClient, type KernelClient } from "@duya-ai/client-sdk/ws";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DuyaSessionClient } from "../core/index.js";
import { resolveKerneldBinary } from "../host/daemon.js";
import { ProductHost } from "./product-host";

it("lists a neutral actor, shows its custom records and budget, and resolves traps without an Agent UI", async () => {
  const folder = mkdtempSync(join(tmpdir(), "duya-raw-host-"));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const dataDir = join(folder, "data");
  const token = randomBytes(32).toString("hex");
  const daemon = spawn(resolveKerneldBinary(), [
    "serve", "--data-dir", dataDir, "--ws-listen", "127.0.0.1:0", "--ws-token-stdin",
  ], { stdio: ["pipe", "ignore", "ignore"] });
  daemon.stdin.end(token);
  let client: KernelClient | undefined;
  try {
    const endpoint = await vi.waitFor(() =>
      JSON.parse(readFileSync(join(dataDir, "kernel-endpoint.json"), "utf8")) as { wsUrl: string },
    );
    const raw = await connectWsClient(endpoint.wsUrl, { token });
    client = raw;
    const sessions = new DuyaSessionClient(raw);
    const name = "mock-raw";
    await raw.harnesses.register(name, {
      type: "command", program: process.execPath,
      args: [join(process.cwd(), "kernel/scripts/fixtures/raw-host-actor.mjs")],
      cwd: null, env: {},
    });
    const { actor_id } = await sessions.createSession({
      harnessSpec: { type: "template", name },
      metadata: { title: "Neutral fixture" },
      mounts: [{ virtual_path: "/workspace", host_path: folder, mode: "read_write" }],
      budget: { max_invocations: 25 },
      grants: [{
        resource_pattern: "/fs", actions: ["write"], policy: "ask", expires_at_ms: null,
        constraints: {
          path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
          allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
        },
      }],
    });
    render(<ProductHost target="web" bridge={{ openExternal: async () => {} }} connect={async () => ({
      kernel: raw, mode: "embedded", address: endpoint.wsUrl,
    })} />);
    fireEvent.click(screen.getByRole("button", { name: "Settings", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Kernel", exact: true }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open diagnostics" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Open diagnostics" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Neutral fixture/ }));
    const details = await screen.findByRole("article", { name: "Actor records" });
    expect(within(details).getByRole("heading", { level: 1 }).textContent).toBe("Neutral fixture");
    expect(within(details).getByText(actor_id, { selector: "code" })).toBeTruthy();
    expect(details.textContent).toContain('"max_invocations": 25');

    const sender = await sessions.openSession(actor_id);
    try {
      await sender.send({ operation: "write_sample", value: "approved payload" });
      fireEvent.click(await within(details).findByRole("button", { name: "Approve" }));
      await within(details).findByText("fixture.custom_record");
      await waitFor(() => expect(details.textContent).toContain('"invocations": 1'));
      expect(details.textContent).toContain('"outcome": "written"');
      expect(readFileSync(join(folder, "fixture.txt"), "utf8")).toBe("approved payload");

      await waitFor(() => expect(within(details).queryByRole("button", { name: "Deny" })).toBeNull());
      await sender.send({ operation: "write_sample", value: "denied payload" });
      fireEvent.click(await within(details).findByRole("button", { name: "Deny" }));
      await waitFor(() => expect(within(details).getAllByText("fixture.custom_record")).toHaveLength(2));
      expect(details.textContent).toContain('"outcome": "TRAP_DENIED"');
      expect(readFileSync(join(folder, "fixture.txt"), "utf8")).toBe("approved payload");
    } finally {
      await sender.close();
    }
  } finally {
    cleanup();
    client?.close();
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise<void>(resolve => daemon.once("exit", () => resolve()));
      daemon.kill("SIGTERM");
      await exited;
    }
    vi.unstubAllGlobals();
    rmSync(folder, { recursive: true, force: true });
  }
}, 15_000);
