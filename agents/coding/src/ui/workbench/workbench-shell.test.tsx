/** @vitest-environment jsdom */
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { createInitialProjection, type SessionProjection } from "../../presentation/projection";
import { CODING_PROTOCOL_ID, CONVERSATION_TRAIT_ID } from "../../protocol";
import { BACKGROUND_TASKS_PANEL } from "../extensions/panel-ids";
import type { UiExtensionRegistry } from "./runtime/registry";

const railRenderSpy = vi.fn();

vi.mock("./session-rail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-rail")>();
  const memo = actual.SessionRail as unknown as {
    type: React.ComponentType<React.ComponentProps<typeof actual.SessionRail>>;
    compare: (prev: React.ComponentProps<typeof actual.SessionRail>, next: React.ComponentProps<typeof actual.SessionRail>) => boolean;
  };
  const Wrapped = React.memo(function SpiedSessionRail(props: React.ComponentProps<typeof actual.SessionRail>) {
    railRenderSpy(props);
    return React.createElement(memo.type, props);
  }, memo.compare);
  return { ...actual, SessionRail: Wrapped };
});

import { WorkbenchShell } from "./WorkbenchShell";
import { WorkbenchStore } from "./workbench-store";

afterEach(() => {
  cleanup();
  railRenderSpy.mockClear();
  localStorage.clear();
});

it("does not re-render SessionRail when WorkbenchShell re-renders for streaming ephemeralByCallId updates", () => {
  const sidebarMount = document.createElement("div");
  const titleActionsMount = document.createElement("div");
  document.body.append(sidebarMount, titleActionsMount);

  const panelPages = [
    { id: BACKGROUND_TASKS_PANEL, title: "Tasks", render: () => null },
    { id: "builtin.files", title: "Files", render: () => null },
    { id: "builtin.code-review", title: "Review", render: () => null },
  ];
  const registry = {
    getWorkspaceInfos: () => [],
    resolveWorkbenchStage: () => null,
    getSidebarSections: () => [],
    getRailActions: () => [],
    // Return a fresh array each call to prove boolean panel presence guards keep callbacks stable.
    getPanelPages: () => [...panelPages],
    getCommands: () => [],
    resolvePanelPage: (id: string) => panelPages.find((page) => page.id === id) ?? null,
  } as unknown as UiExtensionRegistry;

  const base = createInitialProjection("act_shell_memo", CODING_PROTOCOL_ID, "ACTIVE", [CONVERSATION_TRAIT_ID]);
  base.turnStatus = "streaming";
  const sidebarHost = { mount: sidebarMount, titleActionsMount };
  const readSession = async () => null;
  const markdown = { render: (text: string) => text } as unknown as React.ComponentProps<typeof WorkbenchShell>["markdown"];

  const store = new WorkbenchStore(true);
  const makeProps = (projection: SessionProjection): React.ComponentProps<typeof WorkbenchShell> => ({
    projection,
    sessions: [],
    readSession,
    registry,
    sidebarHost,
    store,
    theme: "dark",
    rawMode: false,
    markdown,
    // Inline callback mimics activation.tsx recreating onRunAgentCommand every render.
    onRunAgentCommand: async () => {},
  });

  const { rerender } = render(<WorkbenchShell {...makeProps(base)} />);
  expect(railRenderSpy).toHaveBeenCalledTimes(1);
  const initialRailProps = railRenderSpy.mock.calls[0]![0] as Record<string, unknown>;

  const stream1: SessionProjection = {
    ...base,
    ephemeralByCallId: {
      c1: { callId: "c1", kind: "model", text: "Hello", thinking: "", toolCalls: {} },
    },
  };
  const stream2: SessionProjection = {
    ...base,
    ephemeralByCallId: {
      c1: { callId: "c1", kind: "model", text: "Hello world", thinking: "", toolCalls: {} },
    },
  };

  rerender(<WorkbenchShell {...makeProps(stream1)} />);
  rerender(<WorkbenchShell {...makeProps(stream2)} />);
  expect(railRenderSpy).toHaveBeenCalledTimes(1);

  // Durable projection changes must still trigger a SessionRail update with identical callback references.
  rerender(<WorkbenchShell {...makeProps({ ...stream2, entries: [] })} />);
  expect(railRenderSpy).toHaveBeenCalledTimes(2);
  const nextRailProps = railRenderSpy.mock.calls[1]![0] as Record<string, unknown>;
  for (const key of ["onRun", "focusPending", "openChild", "openJob", "openWorkspaceFiles", "openFile", "openChanges"]) {
    expect(typeof initialRailProps[key]).toBe("function");
    expect(nextRailProps[key]).toBe(initialRailProps[key]);
  }

  sidebarMount.remove();
  titleActionsMount.remove();
});
