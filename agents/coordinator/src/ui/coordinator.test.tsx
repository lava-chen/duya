/** @vitest-environment jsdom */
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parsePluginManifest, resolveContractBindings } from "@duya/plugin";
import manifest from "../../duya-plugin.json";
import type { HostContext } from "@duya/ui";
import { coordinatorPresentation } from "../presentation.js";
import { CoordinatorProjectView } from "./index.js";

afterEach(() => { cleanup(); localStorage.clear(); });
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

it("uses the host sidebar, shows a single repeated error, and lets users open the task panel", async () => {
  const mount = document.createElement("div");
  document.body.append(mount);
  const state = {
    ...coordinatorPresentation.initialize("act_1", "duya.coordinator/v1"),
    replies: [
      { seq: 2, message: "Unable to plan next action after 3 model attempt(s): Model upstream HTTP 400" },
      { seq: 3, message: "Unable to plan next action after 3 model attempt(s): Model upstream HTTP 400" },
    ],
    tasks: { "verify": { id: "verify", changedFiles: ["src/main.ts"], status: "done" } },
  };
  const send = vi.fn(async () => {});
  const host = {
    locale: "zh-CN",
    sidebar: { mount, reportNavigation: vi.fn() },
    sessions: { withPresentation: () => ({
      listSessionSummaries: async () => [{ actorId: "act_1", title: "演示项目", protocol: "duya.coordinator/v1" }],
      openSession: async (actorId: string) => ({ actorId, store: { getSnapshot: () => state, subscribe: () => () => {} }, close: async () => {}, send }),
    }) },
    notify: vi.fn(),
  } as unknown as HostContext;
  try {
    render(<CoordinatorProjectView host={host} />);
    expect(await within(mount).findByRole("button", { name: "演示项目" })).toBeTruthy();
    expect(await screen.findByText("规划失败")).toBeTruthy();
    expect(screen.getAllByText(/HTTP 400/)).toHaveLength(2);
    expect(screen.getByText("×2")).toBeTruthy();
    expect(screen.queryByRole("complementary")).toBeNull();
    const activity = within(mount).getByRole("button", { name: "演示项目的进度" });
    expect(activity.textContent).toContain("1/1");
    fireEvent.click(activity);
    expect(screen.getByRole("button", { name: "项目任务 · 1" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("complementary", { name: "项目任务" })).toBeTruthy();
    expect(screen.getByRole("separator", { name: "调整任务面板宽度" })).toBeTruthy();
    const draft = screen.getByRole("textbox", { name: "项目指令" });
    fireEvent.change(draft, { target: { value: "看下当前进度" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送" })); });
    expect(send).toHaveBeenCalledWith({ kind: "project.message", text: "看下当前进度" });
    await waitFor(() => expect((draft as HTMLTextAreaElement).value).toBe(""));
  } finally {
    cleanup();
    mount.remove();
  }
});

it("keeps the editor focused across layouts and does not send during IME or on Shift+Enter", async () => {
  const state = coordinatorPresentation.initialize("act_1", "duya.coordinator/v1");
  const send = vi.fn().mockRejectedValueOnce(new Error("send failed")).mockResolvedValueOnce(undefined);
  const notify = vi.fn();
  const host = {
    locale: "zh-CN",
    sessions: { withPresentation: () => ({
      listSessionSummaries: async () => [{ actorId: "act_1", title: "演示项目", protocol: "duya.coordinator/v1" }],
      openSession: async (actorId: string) => ({ actorId, store: { getSnapshot: () => state, subscribe: () => () => {} }, close: async () => {}, send }),
    }) },
    notify,
  } as unknown as HostContext;
  render(<CoordinatorProjectView host={host} />);
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "项目指令" });
  await waitFor(() => expect(draft.disabled).toBe(false));
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "发送" });
  expect(button.disabled).toBe(true);

  draft.focus();
  fireEvent.change(draft, { target: { value: "  第一行\n第二行  " } });
  expect(draft.form?.dataset.variant).toBe("multiline");
  expect(document.activeElement).toBe(draft);
  fireEvent.compositionStart(draft);
  fireEvent.keyDown(draft, { key: "Enter" });
  fireEvent.compositionEnd(draft);
  fireEvent.keyDown(draft, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(draft, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(draft, { key: "Enter", repeat: true });
  expect(send).not.toHaveBeenCalled();

  fireEvent.keyDown(draft, { key: "Enter" });
  await waitFor(() => expect(notify).toHaveBeenCalledWith("send failed"));
  expect(draft.value).toBe("  第一行\n第二行  ");
  fireEvent.click(button);
  await waitFor(() => expect(draft.value).toBe(""));
  expect(send.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ kind: "project.start", project_id: "project-act_1", goal: "第一行\n第二行", tasks: [] }]));
  expect(draft.form?.dataset.variant).toBe("compact");
});

it("creates a named project from a local folder without sending anything until the first instruction", async () => {
  const mount = document.createElement("div");
  document.body.append(mount);
  const workspaceBinding = vi.fn((path: string, profile: string) => ({
    environment: { kind: "local", id: "local:default" }, workspace: { roots: [{ path, mode: "read_write" }], cwd: path },
    profile, overrides: { env_vars: {} },
  }));
  const createSession = vi.fn(async (_input: unknown) => ({ actor_id: "project-new", status: "CREATED", cp_seq: 0 }));
  const send = vi.fn(async () => {});
  const openSession = vi.fn(async (id: string) => ({
    actorId: id,
    store: { getSnapshot: () => coordinatorPresentation.initialize(id, "duya.coordinator/v1"), subscribe: () => () => {} },
    close: async () => {}, send,
  }));
  const alternate = parsePluginManifest({
    ...manifest, id: "test:alternate", name: "Alternate",
    agent: { ...manifest.agent, name: "alternate", harnessName: "alternate-worker" },
    contracts: { provides: [{ kind: "harness", id: "duya.harness.worker/v1", harnessName: "alternate-worker",
      trustTier: "in-process-trusted" }] }, optionalDependencies: [],
  });
  const contractPlan = resolveContractBindings({
    plugins:[parsePluginManifest(manifest),alternate].map(item=>({manifest:item,pluginDir:"",source:"bundled"})),
    config:{slotBindings:{"builtin:duya-coordinator":{coding_worker:"test:alternate"}}},
  }).plan;
  const chooseDirectory = vi.fn(async () => "/work/hydro");
  const host = {
    locale: "zh-CN", contractPlan, canCreateLocalSessions: true, notify: vi.fn(), bridge: { chooseDirectory },
    config: { models: async () => ({ profiles: [
      { id:"default",modelId:"main",providerId:"example",accountId:"configured" },
      { id:"review-model",modelId:"review",providerId:"example",accountId:"configured" },
      { id:"unused-model",modelId:"unused",providerId:"example",accountId:"configured" },
    ], accounts:[{ providerId: "example", accountId: "configured", label: "Example" }],
      catalog: [{ providerId: "example", modelId: "main" }, { providerId: "example", modelId: "review" },
        { providerId: "example", modelId: "unused" }] }) },
    sidebar: { mount, reportNavigation: vi.fn() },
    sessions: { workspaceBinding, withPresentation: () => ({
      listSessionSummaries: async () => [{ actorId: "worker", protocol: "duya.coordinator/v1", parentActorId: "other", title: "子任务" }],
      createSession, openSession,
    }) },
  } as unknown as HostContext;
  try {
    render(<CoordinatorProjectView host={host} />);
    const create = within(mount).getByRole("button", { name: "新建项目" });
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
    expect(within(mount).queryByText("子任务")).toBeNull();
    fireEvent.click(create);
    let dialog = screen.getByRole("dialog", { name: "创建项目" });
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    expect(createSession).not.toHaveBeenCalled();
    fireEvent.click(create);
    dialog = screen.getByRole("dialog", { name: "创建项目" });
    const confirm = within(dialog).getByRole<HTMLButtonElement>("button", { name: "创建项目" });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "项目名称" }), { target: { value: "降水融合" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "工作区" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "打开文件夹…" }));
    await within(dialog).findByText("hydro");
    fireEvent.click(await within(dialog).findByText("允许 Worker 使用的模型"));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /review Example/ }));
    fireEvent.click(confirm);
    await waitFor(() => expect(openSession).toHaveBeenCalledExactlyOnceWith("project-new"));
    expect(within(mount).getByRole("button", { name: "降水融合" }).getAttribute("aria-current")).toBe("page");
    expect(workspaceBinding).toHaveBeenCalledExactlyOnceWith("/work/hydro", "workspace");
    expect(createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      metadata: { title: "降水融合" }, harnessSpec: { type: "template", name: "duya-coordinator" },
      mounts: [{ virtual_path: "/workspace", host_path: "/work/hydro", mode: "read_write" }],
      grants: expect.arrayContaining([
        expect.objectContaining({ resource_pattern: "/process", policy: "ask" }),
        expect.objectContaining({ resource_pattern: "/models/review-model", actions: ["complete"] }),
        expect.objectContaining({ resource_pattern: "/actors", actions: ["spawn"],
          constraints: expect.objectContaining({ allowed_harnesses: ["alternate-worker"] }) }),
      ]),
    }));
    const created = createSession.mock.calls[0]?.[0] as {grants:{resource_pattern:string}[]};
    expect(created.grants.map(grant=>grant.resource_pattern)).not.toContain("/models/unused-model");
    expect(created.grants.map(grant=>grant.resource_pattern)).not.toContain("/models/*");
    expect(send).not.toHaveBeenCalled();
    const draft = screen.getByRole("textbox", { name: "项目指令" });
    fireEvent.change(draft, { target: { value: "整理验证指标" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith({
      kind: "project.start", project_id: "project-project-new", goal: "整理验证指标", tasks: [],
    }));
  } finally { cleanup(); mount.remove(); }
});

it("opens the existing project instead of overwriting its plan when choosing the same saved workspace", async () => {
  const mount = document.createElement("div");
  document.body.append(mount);
  const createSession = vi.fn();
  const openSession = vi.fn(async (id: string) => ({
    actorId: id,
    store: { getSnapshot: () => coordinatorPresentation.initialize(id, "duya.coordinator/v1"), subscribe: () => () => {} },
    close: async () => {},
  }));
  const host = {
    locale: "zh-CN", canCreateLocalSessions: true, bridge: {}, notify: vi.fn(),
    config: { localEnvironments: { list: async () => [{ id: "hydro", name: "水文", cwd: "/work/hydro",
      roots: [{ path: "/work/hydro", mode: "read_write" }], envVars: {} }] } },
    sidebar: { mount, reportNavigation: vi.fn() },
    sessions: { withPresentation: () => ({
      listSessionSummaries: async () => [
        { actorId: "first", protocol: "duya.coordinator/v1", title: "其他项目", workspace: "/work/other" },
        { actorId: "hydro", protocol: "duya.coordinator/v1", title: null, workspace: "/work/hydro/" },
      ], createSession, openSession,
    }) },
  } as unknown as HostContext;
  try {
    render(<CoordinatorProjectView host={host} />);
    const add = within(mount).getByRole("button", { name: "新建项目" });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    expect(within(mount).queryByText("项目 2")).toBeNull();
    expect(within(mount).getByRole("button", { name: "hydro" })).toBeTruthy();
    fireEvent.click(add);
    const dialog = screen.getByRole("dialog", { name: "创建项目" });
    fireEvent.click(within(dialog).getByRole("button", { name: "工作区" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /水文/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "打开已有项目" }));
    await waitFor(() => expect(openSession).toHaveBeenLastCalledWith("hydro"));
    expect(createSession).not.toHaveBeenCalled();
  } finally { cleanup(); mount.remove(); }
});

it("keeps native workspace agent conversations independent of the task tracker", async () => {
  const project = {
    ...coordinatorPresentation.initialize("root", "duya.coordinator/v1"),
    native: true, projectId: "p1", userMessages: [{ seq: 1, message: "Inspect requirements" }],
    agents: { worker: { id: "worker", label: "Reviewer", harness: "duya-coding", mode: "worker", status: "PARKED" } },
    documents: { "plans/main.md": "Approved plan" },
  };
  const child = {
    ...coordinatorPresentation.initialize("worker", "duya.coding/v1"),
    entries: [{
      actor_id: "worker", entry_id: "out", entry_seq: 1, parent_id: null, created_at_ms: 1,
      kind: "conversation.assistant_turn", data: { content: [{ type: "text", text: "Worker finding" }, { type: "thinking", text: "Do not show" }] },
    }],
  };
  const send = vi.fn(async () => {});
  const childSend = vi.fn(async () => {});
  const childClose = vi.fn(async () => {});
  const openSession = vi.fn(async (id: string) => ({
    actorId: id,
    store: { getSnapshot: () => id === "root" ? project : child, subscribe: () => () => {} },
    close: id === "root" ? async () => {} : childClose, send: id === "root" ? send : childSend,
  }));
  const host = {
    locale: "en-US", sessions: { withPresentation: () => ({
      listSessionSummaries: async () => [{ actorId: "root", title: "Project", protocol: "duya.coordinator/v1" }],
      openSession,
    }) }, notify: vi.fn(),
  } as unknown as HostContext;
  render(<CoordinatorProjectView host={host} />);
  expect(await screen.findByText("Inspect requirements")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Overview", exact: true }));
  const panel = screen.getByRole("complementary", { name: "Overview" });
  expect(within(panel).queryByText("No tasks yet.")).toBeNull();
  expect(within(panel).getByText("Reviewer")).toBeTruthy();
  const search = within(panel).getByRole("searchbox", { name: "Search threads" });
  fireEvent.change(search, { target: { value: "unrelated search" } });
  expect(within(panel).getByText("No matching threads")).toBeTruthy();
  expect(within(panel).queryByRole("button", { name: "Conversation with Reviewer" })).toBeNull();
  fireEvent.change(search, { target: { value: "reviewer" } });
  expect(within(panel).getByRole("button", { name: "Conversation with Reviewer" })).toBeTruthy();
  fireEvent.click(within(panel).getByRole("tab", { name: "Context" }));
  fireEvent.click(within(panel).getByRole("button", { name: "plans/main.md" }));
  expect(within(panel).getByText("Approved plan")).toBeTruthy();
  fireEvent.click(within(panel).getByRole("tab", { name: "Threads" }));
  fireEvent.click(within(panel).getByRole("button", { name: "Conversation with Reviewer" }));
  expect(await within(panel).findByText("Worker finding")).toBeTruthy();
  expect(within(panel).queryByText("Do not show")).toBeNull();
  fireEvent.change(within(panel).getByRole("textbox", { name: "Message this agent" }), { target: { value: "Check section 2" } });
  await act(async () => { fireEvent.click(within(panel).getByRole("button", { name: "Send to agent" })); });
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: "project.agent.send", actor_id: "worker", text: "Check section 2" });
  expect(childSend).not.toHaveBeenCalled();
  fireEvent.click(within(panel).getByRole("button", { name: "Back to project" }));
  expect(childClose).toHaveBeenCalledOnce();
});

it("renders native constraints, worktree actions, stop, and steer controls", async () => {
  const project = {
    ...coordinatorPresentation.initialize("root", "duya.coordinator/v1"),
    native: true,
    projectId: "p1",
    constraints: [{ key: "ci", scope: "project", text: "Do not push tags", expiresAt: Date.now() + 60_000, revision: 1 }],
    agents: {
      worker: {
        id: "worker", label: "Coder", harness: "duya-coding", mode: "worker", status: "ACTIVE",
        worktree: "/workspace/.duya/worktrees/w1",
      },
    },
  };
  const send = vi.fn(async () => {});
  const host = {
    locale: "en-US",
    sessions: { withPresentation: () => ({
      listSessionSummaries: async () => [{ actorId: "root", title: "Project", protocol: "duya.coordinator/v1" }],
      openSession: async (actorId: string) => ({
        actorId,
        store: { getSnapshot: () => project, subscribe: () => () => {} },
        close: async () => {},
        send,
      }),
    }) },
    notify: vi.fn(),
  } as unknown as HostContext;
  render(<CoordinatorProjectView host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: "Overview", description: "Working · Coder" }));
  const panel = screen.getByRole("complementary", { name: "Overview" });
  expect(within(panel).getByText("Do not push tags")).toBeTruthy();
  expect(within(panel).getByText(/1 unapplied worktree/)).toBeTruthy();

  await act(async () => { fireEvent.click(within(panel).getByRole("button", { name: "Remove" })); });
  expect(send).toHaveBeenCalledWith({ kind: "project.message", text: "/constraint remove project ci" });

  fireEvent.click(within(panel).getByRole("button", { name: "Conversation with Coder" }));
  fireEvent.click(within(panel).getByText(/Agent details/));
  await act(async () => { fireEvent.click(within(panel).getByRole("button", { name: "Apply" })); });
  expect(send).toHaveBeenCalledWith({ kind: "project.agent.worktree", actor_id: "worker", action: "apply" });

  await act(async () => { fireEvent.click(within(panel).getByRole("button", { name: "Stop" })); });
  expect(send).toHaveBeenCalledWith({ kind: "project.agent.stop", actor_id: "worker" });
});

it("keeps approvals and questions ahead of live work, opens evidence, then hides empty activity", async () => {
  const empty = { ...coordinatorPresentation.initialize("root", "duya.coordinator/v1"), native: true };
  const job = { jobId: "report", goal: "Compile results", updatedAtMs: 1, status: "reported",
    doneWhen: ["Compare counts"], verification: ["12 checks"], artifacts: ["out/report.csv"], changedFiles: [], openQuestions: [] };
  const running = {
    ...empty, phase: "active", tasks: { a: { id: "a", title: "Test", status: "in_progress", changedFiles: [] } },
    agents: {
      active: { id: "active", label: "Coder", harness: "duya-coding", mode: "worker", status: "ACTIVE" },
      reviewer: { id: "reviewer", label: "Reviewer", harness: "duya-coding", mode: "worker", status: "PARKED", jobs: [job] },
    },
  };
  let state: unknown = empty;
  let notify = () => {};
  const update = (next: unknown) => act(() => { state = next; notify(); });
  const approveTrap = vi.fn();
  const host = {
    locale: "zh-CN", sessions: { withPresentation: () => ({
      listSessionSummaries: async () => [{ actorId: "root", title: "项目", protocol: "duya.coordinator/v1" }],
      openSession: async (actorId: string) => ({
        actorId,
        store: { getSnapshot: () => state, subscribe: (fn: typeof notify) => { notify = fn; return () => {}; } },
        close: async () => {}, approveTrap,
      }),
    }) },
  } as unknown as HostContext;
  render(<CoordinatorProjectView host={host} />);
  await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "项目指令" }).disabled).toBe(false));
  expect(screen.queryByRole("button", { name: /^项目(?: · \d+)?$/u })).toBeNull();
  const waiting = { ...running, phase: "waiting_human", questions: [{ seq: 1, question: "Which month?", options: [] }] };
  update({ ...waiting, pendingTraps: [{ trap_id: "grant", resource: "/fs", action: "read" }] });
  const toggle = screen.getByRole("button", { name: "概览", description: "1 待审批" });
  expect(toggle.getAttribute("data-attention")).toBe("true");
  fireEvent.click(toggle);
  expect(toggle.hasAttribute("data-attention")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "批准" }));
  expect(approveTrap).toHaveBeenCalledWith("grant");
  update(waiting);
  expect(toggle.textContent).toContain("等你回复");
  fireEvent.click(screen.getByRole("button", { name: "回到问题" }));
  expect(document.activeElement?.textContent).toContain("Which month?");
  update({ ...running, questions: waiting.questions });
  expect(toggle.textContent).toContain("待核验 · Compile results");
  fireEvent.click(toggle);
  const panel = screen.getByRole("complementary");
  expect(within(panel).queryByText("等你处理")).toBeNull();
  const reviewer = within(panel).getByRole("button", { name: "与 Reviewer 的对话" });
  expect(reviewer.textContent).toContain("待 Coordinator 核验");
  expect(reviewer.closest("details")?.dataset.group).toBe("idle");
  expect(within(panel).getByText("Coder").closest("details")?.dataset.group).toBe("working");
  update({ ...running, pendingTraps: [{ trap_id: "child", actor_id: "reviewer", resource: "/fs", action: "write" }] });
  const approvalGroup = within(panel).getByText("等你处理").closest("details")!;
  expect(within(approvalGroup).getByText("Reviewer")).toBeTruthy();
  expect(within(approvalGroup).queryByText("Coder")).toBeNull();
  fireEvent.click(within(approvalGroup).getByRole("button", { name: "批准" }));
  expect(approveTrap).toHaveBeenCalledWith("child");
  update(running);
  fireEvent.click(within(panel).getByText("Reviewer"));
  fireEvent.click(within(panel).getByText("待核验"));
  expect(within(panel).getByText("out/report.csv").closest("details")?.open).toBe(true);
  expect(within(panel).getByText("12 checks")).toBeTruthy();
  expect(within(panel).queryByText("已验收")).toBeNull();
  for (const [status, label] of [["verified", "已核对回执"], ["closed", "已验收"]]) {
    update({ ...running, agents: { reviewer: { ...running.agents.reviewer, jobs: [{ ...job, status }] } } });
    expect(within(panel).getByText(label)).toBeTruthy();
    if (status === "verified") expect(within(panel).queryByText("已验收")).toBeNull();
  }
  update({ ...running, agents: {} });
  expect(toggle.textContent).toContain("执行中 · Test");
  update(empty);
  expect(screen.getByRole("complementary", { name: "概览" })).toBeTruthy();
  expect(toggle.hasAttribute("data-attention")).toBe(false);
  fireEvent.click(toggle);
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("anchors only explicit jobs once and opens the exact worker/job without redirecting the main chat", async () => {
  const base = coordinatorPresentation.initialize("root", "duya.coordinator/v1");
  const job = { jobId: "same", goal: "Check result", updatedAtMs: 1, status: "running",
    doneWhen: [], verification: [], artifacts: [], changedFiles: [], openQuestions: [], sourceMessageSeq: 7 };
  const agent = { label: "First", id: "a", harness: "duya-coding", mode: "worker", status: "PARKED" };
  let state = { ...base, native: true, userMessages: [
    { seq: 31, message: "Check result", sourceMessageSeq: 7 },
    { seq: 36, message: "Check result", sourceMessageSeq: 8 },
    { seq: 44, message: "Check result" },
  ], replies: [
    { seq: 32, message: "Background update" }, { seq: 33, message: "Starting", sourceMessageSeq: 7 },
    { seq: 34, message: "More progress", sourceMessageSeq: 7 },
  ], agents: {
    a: { ...agent, jobs: [job, { ...job, jobId: "older", goal: "Other job", sourceMessageSeq: 8 }] },
    b: { ...agent, id: "b", label: "Second", jobs: [{ ...job, goal: "Another check" }] },
    c: { ...agent, id: "c", label: "Legacy", jobs: [
      { ...job, sourceMessageSeq: undefined },
      { ...job, jobId: "unknown", sourceMessageSeq: 44 },
    ] },
  } };
  let refresh = () => {};
  const send = vi.fn(async () => {});
  const openSession = vi.fn(async (id: string) => ({
    actorId: id,
    store: { getSnapshot: () => id === "root" ? state : coordinatorPresentation.initialize(id, "duya.coding/v1"),
      subscribe: (fn: typeof refresh) => { if (id === "root") refresh = fn; return () => {}; } },
    close: async () => {}, send,
  }));
  const host = { locale: "en-US", sessions: { withPresentation: () => ({
    listSessionSummaries: async () => [{ actorId: "root", title: "Project", protocol: "duya.coordinator/v1" }],
    openSession,
  }) } } as unknown as HostContext;
  render(<CoordinatorProjectView host={host} />);
  const rows = await screen.findAllByRole("list", { name: "Delegated work" });
  expect(rows).toHaveLength(2);
  expect(rows[0]!.previousElementSibling?.textContent).toBe("Starting");
  expect(rows[0]!.dataset.anchor).toBe("reply");
  expect(rows[1]!.dataset.anchor).toBe("user");
  expect(rows[1]!.previousElementSibling?.getAttribute("data-kind")).toBe("user");
  expect(within(rows[0]!).getAllByRole("button")).toHaveLength(2);
  expect(within(rows[1]!).getAllByRole("button")).toHaveLength(1);
  expect(screen.queryByText("Legacy")).toBeNull();
  act(() => {
    state = { ...state, agents: { ...state.agents, a: { ...state.agents.a,
      jobs: state.agents.a.jobs.map(j => ({ ...j, status: "verified" })) } } };
    refresh();
  });
  const row = within(rows[1]!).getByRole("button", { name: /Other job First Receipt checked/ });
  fireEvent.click(row);
  const panel = screen.getByRole("complementary", { name: "Overview" });
  await waitFor(() => expect(openSession).toHaveBeenCalledWith("a"));
  expect(panel.querySelector("details[open] summary")?.textContent).toContain("Other job");
  expect(panel.querySelectorAll("details[open]")).toHaveLength(1);
  expect(screen.getByText("Starting")).toBeTruthy();
  fireEvent.click(within(rows[0]!).getByRole("button", { name: /Another check Second/ }));
  const worker = await within(panel).findByRole("region", { name: "Conversation with Second" });
  await waitFor(() => expect(openSession).toHaveBeenCalledWith("b"));
  expect(document.activeElement?.textContent).toContain("Another check");
  fireEvent.change(within(worker).getByRole("textbox"), { target: { value: "Review" } });
  await act(async () => fireEvent.click(within(worker).getByRole("button", { name: "Send to agent" })));
  expect(send.mock.calls).toEqual([[{ kind: "project.agent.send", actor_id: "b", text: "Review" }]]);
  fireEvent.click(within(panel).getByRole("button", { name: "Back to project" }));
  expect(within(screen.getByRole("complementary")).getByText("Legacy")).toBeTruthy();
  expect(screen.getByText("Starting")).toBeTruthy();
});
