import { expect, it, vi } from "vitest";
import type { ChannelMessage, JournalEvent } from "@duya-ai/protocol";
import type { CodingRuntime } from "@duya/agent-coding";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { coordinatorPresentation } from "../presentation.js";
import { addProjectMaterial } from "./project-document.js";
import { routeInput } from "./native-coordinator.js";
import { actionsByName } from "./native-tools.js";
import { restoreProject } from "./project-store.js";
import { buildCoordinatorStateBlock } from "./state-block.js";

const material = { kind: "project.material.add", title: "三花间", content: "# Original\n\nUse UTC." };

it("keeps client imports in the canonical index, and out of conversation, prompts and grants", async () => {
  const commit = vi.fn();
  const runtime = { actorId: "root", commit, state: {} } as unknown as CodingRuntime;
  const clientInput = { seq: 1, priority: "normal", sender: { kind: "client" }, payload: material } as unknown as ChannelMessage;
  expect(await routeInput(clientInput, runtime)).toBeNull();
  const { controlState, events, ackedSeqs } = commit.mock.calls[0]![0];
  expect(ackedSeqs).toEqual([1]);
  expect(events).toHaveLength(1);
  const event = { ...events[0], actor_id: "root", seq: 8 } as JournalEvent;
  const view = coordinatorPresentation.reduce(coordinatorPresentation.initialize("root", "duya.coordinator/v1"), { type: "journal_event", event });
  const path = "inputs/三花间.md";
  expect(view.documents[path]).toBe(material.content);
  expect(view.userDocuments).toEqual([path]);
  expect(view.userMessages).toEqual([]);
  const project = restoreProject(JSON.parse(JSON.stringify(controlState.extensionState["duya.coordinator"])), "root");
  expect(project.documentIndex).toMatchObject([{ path, bytes: Buffer.byteLength(material.content) }]);
  expect(buildCoordinatorStateBlock(project).join("")).not.toContain(material.content);
  const ctx = { project, conn: {} as HarnessConnection, events: [], key: "doc", history: [], checkpoint: async () => {} };
  expect(await actionsByName.get("list_project_documents")!.run({}, ctx)).toEqual([path]);
  expect(await actionsByName.get("read_project_document")!.run({ path }, ctx)).toEqual({ path, content: material.content, origin: "user" });
});

it("prevents actors or delegated children from claiming user authorship", async () => {
  for (const delegatedTask of [undefined, { parentActorId: "parent" }]) {
    const commit = vi.fn();
    const sender = delegatedTask ? { kind: "client" } : { kind: "actor", id: "worker" };
    await routeInput({ seq: 5, priority: "normal", sender, payload: material } as unknown as ChannelMessage,
      { actorId: "root", state: { delegatedTask }, commit } as unknown as CodingRuntime);
    expect(commit).toHaveBeenCalledWith({ ackedSeqs: [5] });
  }
});

it("rejects overwrites, namespace spoofing, traversal, oversized or binary inputs without modifying state", async () => {
  const project = restoreProject(null, "root");
  addProjectMaterial(project, { ...material, title: "data" });
  const before = structuredClone(project);
  const tool = actionsByName.get("write_project_document")!;
  for (const path of ["inputs/data.md", "inputs/fake.md"]) {
    await expect(tool.run({ path, content: "other" }, { project, conn: {} as HarnessConnection, events: [], key: "doc", history: [], checkpoint: async () => {} })).rejects.toThrow();
  }
  for (const change of [{ title: "data" }, { title: "../notes" }, { title: "/etc/passwd" }, { content: "a".repeat(16001) }, { content: "x\0y" }]) {
    expect(() => addProjectMaterial(project, { ...material, ...change })).toThrow();
  }
  expect(project).toEqual(before);
});
