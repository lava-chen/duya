/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CapabilityGrant, GrantPolicy, TrapRecord } from "@duya-ai/protocol";
import { buildCodingGrants, codingPermissionOverview } from "../../../permissions";
import { createInitialProjection } from "../../../presentation/projection";
import type { UiRenderContext } from "../../extensions/rendering";
import { CodingPermissionHostContext } from "./permission-context";
import { CodingPermissionApprovalCard, SessionApproval, SessionPermissionMenu } from "./session-permissions";

if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}
afterEach(cleanup);

const stock = (mode: "ask" | "auto-approve" = "ask"): CapabilityGrant[] =>
  buildCodingGrants(mode, { kernelGrantPolicy: mode === "ask" ? "ask" : "allow" }).map((rule, i) => ({
    ...rule, actor_id: "fixture", grant_id: String(i), revoked_at_ms: null, created_at_ms: 1,
  }));

function codegraph() {
  const mcp = stock("auto-approve").find(rule => rule.resource_pattern === "/ext/mcp/*")!;
  return { ...mcp, resource_pattern: "/ext/mcp/codegraph-project/tools/codegraph_explore/binding", actions: ["call"] };
}

it("keeps Ask / Auto / Full Pass always selectable on Dreaming and scoped-MCP sessions", async () => {
  const send = vi.fn(async () => ({ seq: 1 }));
  const projection = createInitialProjection("fixture", "duya.coding/v1", "ACTIVE");
  projection.permissionState = { mode: "auto", sessionRules: [], persistedRules: [] };
  render(<SessionPermissionMenu zh projection={projection} session={{
    actorId: "fixture",
    send,
    readGrantPolicies: async () => ({ grants: [codegraph()], editable: true }),
    setGrantPolicies: vi.fn(),
    approveTrap: vi.fn(),
    denyTrap: vi.fn(),
  }} />);
  const trigger = screen.getByRole("button", { name: "权限模式" });
  expect(trigger.textContent).toBe("Auto");
  fireEvent.click(trigger);
  const items = await screen.findAllByRole("menuitemcheckbox");
  expect(items).toHaveLength(3);
  expect(items.every(item => item.getAttribute("aria-disabled") !== "true" && !item.hasAttribute("disabled"))).toBe(true);
  expect(screen.queryByText("受限权限")).toBeNull();

  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /^Ask/ }));
  await waitFor(() => expect(send).toHaveBeenCalledWith({ kind: "coding_set_permission_mode", mode: "ask" }));
  expect(trigger.textContent).toBe("Ask");

  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /^Full Pass/ }));
  fireEvent.click(screen.getByRole("button", { name: "启用 Full Pass" }));
  await waitFor(() => expect(send).toHaveBeenCalledWith({ kind: "coding_set_permission_mode", mode: "full-pass" }));
  expect(trigger.textContent).toBe("Full Pass");
});

it("still honors legacy scoped-grant overview and legacy Kernel grant mode switching when send is absent", async () => {
  const normal = stock("ask");
  expect(codingPermissionOverview(normal)).toMatchObject({ standard: true, mode: "ask" });
  expect(codingPermissionOverview([...normal, { ...codegraph(), grant_id: "scope", policy: "deny" }]))
    .toMatchObject({ standard: false, mode: null, mcp: "restricted" });

  let grants = stock("ask");
  const write = vi.fn(async (policies: Record<string, GrantPolicy>) => {
    grants = grants.map(row => ({ ...row, policy: policies[row.grant_id] ?? row.policy }));
    return { updated: true };
  });
  render(<SessionPermissionMenu zh={false} session={{
    actorId: "fixture",
    readGrantPolicies: async () => ({ grants, editable: true }),
    setGrantPolicies: write,
    approveTrap: vi.fn(),
    denyTrap: vi.fn(),
  }} />);
  const menu = screen.getByRole("button", { name: "Permission mode" });
  await waitFor(() => expect(menu.textContent).toBe("Ask"));
  fireEvent.click(menu);
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /^Full Pass/ }));
  fireEvent.click(screen.getByRole("button", { name: "Enable Full Pass" }));
  await waitFor(() => expect(menu.textContent).toBe("Full Pass"));
  expect(write).toHaveBeenCalledTimes(1);
});

it("renders CodingPermissionApprovalCard with allow_once, allow_session, allow_always, and deny", async () => {
  const respondInteraction = vi.fn(async () => {});
  const pluginService = vi.fn(async () => ({ defaultMode: "auto", rules: [] }));
  const ctx = {
    theme: "dark",
    rawMode: false,
    protocol: "duya.coding/v1",
    traits: [],
    markdown: { id: "m", render: () => null },
    respondInteraction,
    renderToolCall: () => null,
    renderToolResult: () => null,
  } as unknown as UiRenderContext;

  render(
    <CodingPermissionHostContext.Provider value={{ pluginService, workspace: "/repo" }}>
      <CodingPermissionApprovalCard
        ctx={ctx}
        req={{
          id: "perm_1",
          uiKind: "coding.permission_approval",
          assistantEntryId: "a1",
          toolCallId: "tc_1",
          toolName: "bash",
          payload: {
            kind: "shell",
            title: "Run this command?",
            summary: "cargo test",
            reason: "Workspace command (cargo)",
            risk: "workspace_dev",
            command: "cargo test",
            proposedRule: {
              matcher: { kind: "shell_prefix", prefix: ["cargo", "test"] },
              label: "cargo test *",
              allowPersist: true,
            },
          },
        }}
      />
    </CodingPermissionHostContext.Provider>,
  );

  expect(screen.getByText("Run this command?")).toBeTruthy();
  expect(screen.getByText("Allow once")).toBeTruthy();
  expect(screen.getByText("Allow cargo test * for this session")).toBeTruthy();
  expect(screen.getByText("Always allow cargo test *")).toBeTruthy();
  expect(screen.getByText("Deny")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /Always allow cargo test \*/ }));
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  await waitFor(() => expect(respondInteraction).toHaveBeenCalledTimes(1));
  expect(pluginService).toHaveBeenCalledWith("coding-permissions-add-rule", expect.objectContaining({
    workspace: "/repo",
    rule: expect.objectContaining({ scope: "workspace", label: "cargo test *" }),
  }));
  expect(respondInteraction).toHaveBeenCalledWith("perm_1", expect.objectContaining({
    decision: "allow_always",
    rule: expect.objectContaining({ scope: "workspace", label: "cargo test *" }),
  }));
});

it("shows the MCP target rather than an internals URI and approves exactly one legacy trap", async () => {
  const trap = { trap_id: "one", actor_id: "fixture", resource: "/ext/mcp/demo/tools/read_item", action: "call",
    prompt: { args: { id: "file-1", __duya_mcp_expected_binding: "internal-id" } } } as TrapRecord;
  const approveTrap = vi.fn<React.ComponentProps<typeof SessionApproval>["session"]["approveTrap"]>();
  approveTrap.mockResolvedValue({ trap_status: "APPROVED" } as Awaited<ReturnType<typeof approveTrap>>);
  render(<SessionApproval trap={trap} zh={false} session={{ actorId: "fixture", approveTrap, denyTrap: vi.fn() }} />);
  expect(screen.getByText("Allow this MCP call?")).toBeTruthy();
  expect(screen.getByText("demo / read_item")).toBeTruthy();
  expect(screen.queryByText(/internal-id/)).toBeNull();
  const submit = screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect(approveTrap).not.toHaveBeenCalled();
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByLabelText("Tool approval")).toBeNull());
  expect(approveTrap).toHaveBeenCalledExactlyOnceWith("one");
});
