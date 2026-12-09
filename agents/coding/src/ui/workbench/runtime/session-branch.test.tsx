/** @vitest-environment jsdom */
import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import type { OpenSessionHandle } from "@duya/plugin/session";
import { createInitialProjection, type SessionProjection } from "../../../presentation/projection";
import { encodeCodingInput } from "../../../presentation";
import { CODING_PROTOCOL_ID, CONVERSATION_TRAIT_ID } from "../../../protocol";
import { fixtureSessionHub } from "../../testing";
import { activateUi, UiShellHost } from "./activation";

if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

afterEach(cleanup);

function message(id: string, checkpoint?: number, actorId = "source"): StateEntryRecord {
  return { actor_id: actorId, entry_id: id, parent_id: null, entry_seq: 1, created_at_ms: 0,
    kind: "conversation.user_msg",
    data: { kind: "conversation.user_msg", content: [{ type: "text", text: id }], channelSeq: 1,
      ...(checkpoint !== undefined ? { editForkCheckpoint: checkpoint } : {}) } };
}

async function renderWorkbench({running = false, stillActive = false, forkError = false} = {}) {
  const current: SessionProjection = {
    ...createInitialProjection("source", CODING_PROTOCOL_ID, running || stillActive ? "ACTIVE" : "PARKED", [CONVERSATION_TRAIT_ID]),
    running, turnStatus: running ? "streaming" : "completed", durableTurnSeen: true,
    cpSeq: 12, entries: [message("older"), message("keep the original", 6), message("inherited", 3, "parent")],
  };
  const child = createInitialProjection("fork", CODING_PROTOCOL_ID);
  const fork = vi.fn<OpenSessionHandle<SessionProjection>["fork"]>().mockImplementation(async () => {
    if (forkError) throw new Error("unavailable");
    return { actor_id: "fork", status: "CREATED", cp_seq: 1 };
  });
  const sendOriginal = vi.fn();
  const sendFork = vi.fn().mockResolvedValue({ seq: 1, actor_woken: true });
  const hub = fixtureSessionHub(actorId => ({
    actorId, store: { getSnapshot: () => actorId === "source" ? current : child, subscribe: () => () => {} },
    fork, send: actorId === "source" ? sendOriginal : sendFork,
  }));
  await hub.openOrFocus("source");
  render(<UiShellHost activated={activateUi({})} hub={hub} />);
  return { current, hub, fork, sendOriginal, sendFork };
}

describe("Coding conversation branches", () => {
  it.each([false, true])("forks from a settled head without sending (before idle park: %s)", async stillActive => {
    const {hub, fork, sendOriginal, sendFork} = await renderWorkbench({stillActive});
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Fork conversation" }));
    const dialog = await screen.findByRole("dialog", { name: "Fork conversation" });
    expect(dialog).toHaveTextContent("Files and external actions are not rolled back");
    fireEvent.click(within(dialog).getByRole("button", { name: "Create branch" }));
    await waitFor(() => expect(hub.getSnapshot().activeActorId).toBe("fork"));
    expect(fork).toHaveBeenCalledExactlyOnceWith({ atCpSeq: 12 });
    expect(sendOriginal).not.toHaveBeenCalled();
    expect(sendFork).not.toHaveBeenCalled();
  });

  it("prefills a marked message and resends the revised text only on its fork", async () => {
    const {hub, fork, sendOriginal, sendFork} = await renderWorkbench();
    const buttons = screen.getAllByRole("button", { name: "Edit in a new branch" });
    expect(buttons).toHaveLength(1); // No guessed checkpoint for legacy or inherited history.
    fireEvent.click(buttons[0]!);
    const dialog = await screen.findByRole("dialog", { name: "Edit message in a new branch" });
    const editor = within(dialog).getByRole("textbox", { name: "Revised message" });
    expect(editor).toHaveValue("keep the original");
    expect(within(dialog).getByRole("button", { name: "Fork and send" })).toBeDisabled();
    fireEvent.change(editor, { target: { value: "replacement" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Fork and send" }));
    await waitFor(() => expect(sendFork).toHaveBeenCalledExactlyOnceWith(
      encodeCodingInput("replacement"), "coding-edit-fork:keep the original"));
    expect(fork).toHaveBeenCalledExactlyOnceWith({ atCpSeq: 6 });
    expect(sendOriginal).not.toHaveBeenCalled();
    expect(hub.getSnapshot().activeActorId).toBe("fork");
  });

  it("does not retry a fork automatically if its result is unknown", async () => {
    const {fork, hub, sendOriginal, sendFork} = await renderWorkbench({forkError:true});
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Fork conversation" }));
    const dialog = await screen.findByRole("dialog", { name: "Fork conversation" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create branch" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Check the conversation list");
    expect(fork).toHaveBeenCalledTimes(1);
    expect(hub.getSnapshot().activeActorId).toBe("source");
    expect(sendOriginal).not.toHaveBeenCalled();
    expect(sendFork).not.toHaveBeenCalled();
  });

  it("does not allow branches from an active conversation", async () => {
    const {fork} = await renderWorkbench({running:true});
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.queryByRole("menuitem", { name: "Fork conversation" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit in a new branch" })).not.toBeInTheDocument();
    expect(fork).not.toHaveBeenCalled();
  });
});
