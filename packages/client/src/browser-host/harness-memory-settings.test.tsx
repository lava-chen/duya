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
  const save = vi.fn(async (_revision, value) => ({ revision: 2, value }));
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
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await screen.findByRole("button", { name: "Saved" });
  expect(save).toHaveBeenLastCalledWith(1, { memory: { providerId: "memory", enabled: true,
    readPersonal: true, readWorkspace: false, contribute: false, propose: false, workspace: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Configure", exact: true }));
  fireEvent.click(screen.getByRole("switch", { name: "Allow session contribution" }));
  expect(screen.getByRole("switch", { name: "Read workspace memory" })).not.toBeChecked();
  expect(screen.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save", exact: true })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(2, { memory: { providerId: "memory", enabled: true,
    readPersonal: true, readWorkspace: false, contribute: true, propose: false, workspace: "/work" } }));
});
