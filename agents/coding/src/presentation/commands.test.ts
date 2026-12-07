import { describe, expect, it, vi } from "vitest";
import { parseAgentCommands } from "../protocol.js";
import type { ClientListActorEntriesReply } from "@duya-ai/protocol";
import { getAgentCommands, sendAgentCommand } from "./commands.js";
import { createInitialProjection, reduceSessionProjection } from "./projection.js";

class SessionStore {
  private state = createInitialProjection("a", "custom/v1");
  getSnapshot = () => this.state;
  dispatch(action: Parameters<typeof reduceSessionProjection>[1]) {
    this.state = reduceSessionProjection(this.state, action);
  }
}

function publish(store: SessionStore, seq: number, commands: unknown) {
  store.dispatch({ type: "entries_synced", reply: {
    actor_id: "a", cp_seq: seq, head_entry_id: `e_${seq}`, base_entry_id: null, actor_last_entry_seq: seq,
    entries: [{ actor_id: "a", entry_id: `e_${seq}`, entry_seq: seq, parent_id: null,
      kind: "common.commands", data: { kind: "common.commands", commands }, created_at_ms: seq }],
  } as ClientListActorEntriesReply });
}

describe("Harness command discovery", () => {
  it("validates catalog collisions and malformed descriptors", () => {
    expect(() => parseAgentCommands([{ name: "a", aliases: ["same"], description: "A" }, { name: "same", description: "B" }])).toThrow("Duplicate");
    expect(() => parseAgentCommands([{ name: "bad/name", description: "A" }])).toThrow("Invalid");
    expect(() => parseAgentCommands([{ name: "a", description: "A", required: true }])).toThrow("Invalid");
  });

  it("uses the latest catalog, canonicalizes aliases, and rejects removed or malformed commands", async () => {
    const store = new SessionStore();
    const send = vi.fn(async () => ({ seq: 1, actor_woken: true }));
    expect(getAgentCommands(store.getSnapshot())).toEqual([]);
    publish(store, 1, [{ name: "custom", aliases: ["c"], description: "Action", argument: "<value>", required: true }]);
    await sendAgentCommand({ store, send }, "c", "value");
    expect(send).toHaveBeenCalledWith({ kind: "agent_command", command: "custom", argument: "value" });
    await expect(sendAgentCommand({ store, send }, "custom")).rejects.toThrow("Usage");
    publish(store, 2, []);
    await expect(sendAgentCommand({ store, send }, "custom", "value")).rejects.toThrow("Unknown");
    publish(store, 3, [{ name: 42 }]);
    expect(getAgentCommands(store.getSnapshot())).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
