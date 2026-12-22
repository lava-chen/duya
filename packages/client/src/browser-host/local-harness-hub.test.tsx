/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalHarnessInspection, LocalHarnessPort, PluginItem } from "./configuration";
import { PluginHub, isLaunchablePlugin } from "./plugin-hub";

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.open = false;
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

const inspection: LocalHarnessInspection = {
  id: "local.example-echo",
  name: "Example Echo",
  version: "0.2.0",
  description: "Minimal echo Harness",
  harnessName: "example-echo",
  protocolId: "example-echo/v1",
  trustTier: "local",
  entrypoint: { program: "node", args: ["dist/index.mjs"] },
  requires: {
    models: ["default"],
    resources: [{ resource: "/fs", actions: ["read"], reason: "Read sample input" }],
  },
  workerCount: 1,
  integrity: "sha256:0123456789abcdef",
  approval: "required",
  sourceDir: "/tmp/example-echo",
};

const installedEcho: PluginItem = {
  id: "local.example-echo",
  name: "Example Echo",
  description: "Minimal echo Harness",
  version: "0.2.0",
  enabled: true,
  builtin: false,
  view: false,
  harness: "example-echo",
  protocol: "example-echo/v1",
};

function makeLocalHarnesses(overrides?: Partial<LocalHarnessPort>): LocalHarnessPort {
  return {
    inspect: vi.fn(async () => inspection),
    install: vi.fn(async () => ({
      id: inspection.id,
      message: "Installed",
      registered: [inspection.harnessName],
      unregistered: [],
      version: inspection.version,
      harnessName: inspection.harnessName,
      integrity: inspection.integrity,
      enabled: true,
    })),
    uninstall: vi.fn(async () => ({
      id: inspection.id,
      message: "Uninstalled",
      registered: [],
      unregistered: [inspection.harnessName],
    })),
    setEnabled: vi.fn(async (_id, enabled) => ({
      id: inspection.id,
      message: enabled ? "Enabled" : "Disabled",
      registered: enabled ? [inspection.harnessName] : [],
      unregistered: enabled ? [] : [inspection.harnessName],
      enabled,
    })),
    sync: vi.fn(async () => ({})),
    ...overrides,
  };
}

describe("PluginHub local Harness management", () => {
  it("treats enabled Harnesses as launchable even without a custom view", () => {
    expect(isLaunchablePlugin(installedEcho)).toBe(true);
    expect(isLaunchablePlugin({ ...installedEcho, enabled: false })).toBe(false);
    expect(isLaunchablePlugin({ id: "plain", name: "Plain", enabled: true, view: false })).toBe(false);
  });

  it("inspects a local Harness directory, displays SHA-256 and requirements, and installs on confirmation", async () => {
    const localHarnesses = makeLocalHarnesses();
    const chooseDirectory = vi.fn(async () => "/tmp/example-echo");
    const refresh = vi.fn();

    render(
      <PluginHub
        initialCategory="harnesses"
        zh={false}
        connected
        connecting={false}
        refreshing={false}
        plugins={[]}
        open={vi.fn()}
        connect={vi.fn()}
        refresh={refresh}
        toggle={vi.fn(async () => {})}
        localHarnesses={localHarnesses}
        chooseDirectory={chooseDirectory}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Install local Harness…" }));

    await waitFor(() => expect(chooseDirectory).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(localHarnesses.inspect).toHaveBeenCalledWith("/tmp/example-echo"));

    const dialog = await screen.findByRole("dialog", { name: "Trust & install local Harness" });
    expect(within(dialog).getByText("Example Echo")).toBeInTheDocument();
    expect(within(dialog).getByText("local.example-echo")).toBeInTheDocument();
    expect(within(dialog).getByText("0.2.0")).toBeInTheDocument();
    expect(within(dialog).getByText("example-echo")).toBeInTheDocument();
    expect(within(dialog).getByText("example-echo/v1")).toBeInTheDocument();
    expect(within(dialog).getByText("node dist/index.mjs")).toBeInTheDocument();
    expect(within(dialog).getByText("sha256:0123456789abcdef")).toBeInTheDocument();
    expect(within(dialog).getByText("default")).toBeInTheDocument();
    expect(within(dialog).getByText("/fs")).toBeInTheDocument();
    expect(within(dialog).getByText("read")).toBeInTheDocument();
    expect(within(dialog).getByText("1")).toBeInTheDocument();

    expect(localHarnesses.install).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Trust & Install" }));

    await waitFor(() => expect(localHarnesses.install).toHaveBeenCalledWith("/tmp/example-echo"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("shows protocol, opens workbench, toggles enablement, and confirms uninstall in details", async () => {
    const localHarnesses = makeLocalHarnesses();
    const open = vi.fn();
    const toggle = vi.fn(async () => {});
    const refresh = vi.fn();

    render(
      <PluginHub
        initialCategory="harnesses"
        zh={false}
        connected
        connecting={false}
        refreshing={false}
        plugins={[installedEcho]}
        open={open}
        connect={vi.fn()}
        refresh={refresh}
        toggle={toggle}
        localHarnesses={localHarnesses}
        chooseDirectory={vi.fn(async () => null)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Details for Example Echo" }));

    expect(await screen.findByText("Protocol")).toBeInTheDocument();
    expect(screen.getByText("example-echo/v1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open workbench" }));
    expect(open).toHaveBeenCalledWith("local.example-echo");

    fireEvent.click(screen.getByRole("switch", { name: "Enable plug-in" }));
    await waitFor(() => expect(toggle).toHaveBeenCalledWith("local.example-echo", false));

    fireEvent.click(screen.getByRole("button", { name: "Uninstall" }));
    expect(localHarnesses.uninstall).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(localHarnesses.uninstall).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Uninstall" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm uninstall" }));

    await waitFor(() => expect(localHarnesses.uninstall).toHaveBeenCalledWith("local.example-echo"));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("heading", { name: "Plugin Hub" })).toBeInTheDocument();
  });

  it("displays an inline error when inspecting a local Harness fails", async () => {
    const localHarnesses = makeLocalHarnesses({
      inspect: vi.fn(async () => {
        throw new Error("Missing duya-plugin.json");
      }),
    });

    render(
      <PluginHub
        initialCategory="harnesses"
        zh={false}
        connected
        connecting={false}
        refreshing={false}
        plugins={[]}
        open={vi.fn()}
        connect={vi.fn()}
        refresh={vi.fn()}
        toggle={vi.fn(async () => {})}
        localHarnesses={localHarnesses}
        chooseDirectory={vi.fn(async () => "/tmp/bad-harness")}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Install local Harness…" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Missing duya-plugin.json");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
