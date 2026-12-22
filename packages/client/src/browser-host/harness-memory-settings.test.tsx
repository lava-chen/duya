/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginManifest } from "@duya/plugin";
import { HarnessMemorySettings } from "./harness-memory-settings";

afterEach(cleanup);

it("makes the single-provider setup personal-only and preserves a separate workspace grant", async () => {
  const capability = "duya.memory.read/v1";
  const manifest = { agent: {}, contracts: { consumes: [{ capability }] } } as unknown as PluginManifest;
  const providers = [{ id: "memory", name: "Dreaming", contracts: {
    provides: [{ kind: "resource", id: capability, trustTier: "kernel-provider" }],
  } }] as unknown as PluginManifest[];
  const save = vi.fn(async (revision: number, value) => ({ revision: revision + 1, value }));
  render(<HarnessMemorySettings manifest={manifest} providers={providers} locale="en"
    service={async () => ({ sessionEvidence: true })}
    chooseDirectory={async () => "/work"}
    settings={{ load: async () => ({ revision: 1, value: {} }), save }} />);
  const master = await screen.findByRole("switch", { name: "Use long-term memory" });
  expect(screen.queryByRole("switch", { name: "Read personal memory" })).toBeNull();
  fireEvent.click(master);
  expect(screen.queryByRole("combobox", { name: "Memory source" })).toBeNull();
  expect(screen.getByRole("switch", { name: "Read personal memory" })).toBeChecked();
  expect(screen.queryByRole("switch", { name: "Allow session contribution" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save", exact: true })).toBeNull();
  expect(save).toHaveBeenLastCalledWith(1, { memory: { providerId: "memory", enabled: true,
    readPersonal: true, readWorkspace: false, contribute: false, propose: false, workspace: "" } });
  await waitFor(() => expect(master).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Configure", exact: true }));
  const contribute = screen.getByRole("switch", { name: "Allow session contribution" });
  expect(contribute).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
  await waitFor(() => expect(contribute).toBeEnabled());
  expect(contribute).not.toBeChecked();
  expect(save).toHaveBeenLastCalledWith(2, { memory: { providerId: "memory", enabled: true,
    readPersonal: true, readWorkspace: false, contribute: false, propose: false, workspace: "/work" } });
  fireEvent.click(contribute);
  expect(screen.getByRole("switch", { name: "Read workspace memory" })).not.toBeChecked();
  await waitFor(() => expect(master).toBeEnabled());
  expect(save).toHaveBeenLastCalledWith(3, { memory: { providerId: "memory", enabled: true,
    readPersonal: true, readWorkspace: false, contribute: true, propose: false, workspace: "/work" } });
  fireEvent.click(master);
  await waitFor(() => expect(master).toBeEnabled());
  expect(master).not.toBeChecked();
  expect(save).toHaveBeenLastCalledWith(4, { memory: expect.objectContaining({ enabled: false }) });
});

it("restores the last persisted settings when autosave fails", async () => {
  const capability = "duya.memory.read/v1";
  const manifest = { agent: {}, contracts: { consumes: [{ capability }] } } as unknown as PluginManifest;
  const providers = [{ id: "memory", contracts: { provides: [
    { kind: "resource", id: capability, trustTier: "kernel-provider" },
  ] } }] as unknown as PluginManifest[];
  const save = vi.fn(async () => { throw new Error("revision conflict"); });
  render(<HarnessMemorySettings manifest={manifest} providers={providers} locale="en"
    settings={{ load: async () => ({ revision: 1, value: {} }), save }} />);
  const master = await screen.findByRole("switch", { name: "Use long-term memory" });
  fireEvent.click(master);
  await screen.findByRole("alert");
  expect(master).not.toBeChecked();
  expect(master).toBeEnabled();
});

it("starts per-project reflection from a read-only personal setup without selecting folders", async () => {
  const capability = "duya.memory.read/v1";
  const manifest = { agent: {}, contracts: { consumes: [{ capability }] } } as unknown as PluginManifest;
  const providers = [{ id: "dream", contracts: { provides: [
    { kind: "resource", id: capability, trustTier: "kernel-provider" },
  ] } }] as unknown as PluginManifest[];
  const save = vi.fn(async (revision: number, value) => ({ revision: revision + 1, value }));
  const memory = { enabled: true, providerId: "dream", readPersonal: true };
  const service = vi.fn(async (op: string) => op === "status"
    ? { sessionEvidence: true, projectProvider: "dream" }
    : ["first", "second"].map(profile => ({ profile, provider: "test", model: profile, endpoint: "https://" + profile,
      local: false, approval: "approval-" + profile })));
  render(<HarnessMemorySettings manifest={manifest} providers={providers} locale="en" service={service}
    settings={{ load: async () => ({ revision: 1, value: { memory } }), save }} />);
  const generate = await screen.findByRole("switch", { name: "Generate memories automatically" });
  expect(generate).not.toBeChecked();
  expect(screen.getAllByRole("switch")).toHaveLength(2);
  expect(screen.queryByText("Workspace permissions")).toBeNull();
  fireEvent.change(await screen.findByRole("combobox", { name: "Reflection model" }), { target: { value: "second" } });
  expect(screen.getByText(/https:\/\/second/)).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(generate);
  await waitFor(() => expect(generate).toBeEnabled());
  expect(save).toHaveBeenCalledWith(1, { memory: expect.objectContaining({ ...memory, readProjects: true, workspace: "",
    projectAutomation: { profile: "second", approval: "approval-second", id: expect.any(String) } }) });
  fireEvent.click(screen.getByRole("switch", { name: "Use long-term memory" }));
  await waitFor(() => expect(generate).toBeDisabled());
  expect(generate).not.toBeChecked();
  expect(save).toHaveBeenLastCalledWith(2, { memory: expect.objectContaining({ enabled: false, projectAutomation: null }) });
});
