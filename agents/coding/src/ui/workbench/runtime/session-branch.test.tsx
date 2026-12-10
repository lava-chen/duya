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

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

function message(id: string, checkpoint?: number, actorId = "source", turnId?: string): StateEntryRecord {
  return { actor_id: actorId, entry_id: id, parent_id: null, entry_seq: 1, created_at_ms: 0,
    kind: "conversation.user_msg",
    data: { kind: "conversation.user_msg", content: [{ type: "text", text: id }], channelSeq: 1, ...(turnId ? { turnId } : {}),
      ...(checkpoint !== undefined ? { editForkCheckpoint: checkpoint } : {}) } };
}

async function renderWorkbench({running = false, stillActive = false, forkError = false} = {}) {
  const current: SessionProjection = {
    ...createInitialProjection("source", CODING_PROTOCOL_ID, running || stillActive ? "ACTIVE" : "PARKED", [CONVERSATION_TRAIT_ID]),
    running, turnStatus: running ? "streaming" : "completed", durableTurnSeen: true,
    cpSeq: 12, entries: [message("older"), message("keep the original", 6, "source", "turn-1"), message("inherited", 3, "parent"),
      { actor_id: "source", entry_id: "reply-1", parent_id: null, entry_seq: 2, created_at_ms: 0,
        kind: "conversation.assistant_turn", data: { turnId: "turn-1", stopReason: "end_turn", forkCheckpoint: 9,
          content: [{ type: "text", text: "Here is the answer." }] } }],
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

  it.each(["user", "assistant"])("forks from the marked completed turn for a %s message", async kind => {
    const {hub, fork, sendFork} = await renderWorkbench();
    const footer = document.querySelector<HTMLElement>(`[data-message-actions="${kind}"]` + ":has(button[aria-label='Fork from here'])")!;
    fireEvent.click(within(footer).getByRole("button", { name: "Fork from here" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Fork conversation" })).getByRole("button", { name: "Create branch" }));
    await waitFor(() => expect(hub.getSnapshot().activeActorId).toBe("fork"));
    expect(fork).toHaveBeenCalledOnce();
    expect(fork).toHaveBeenCalledWith({ atCpSeq: 9 });
    expect(sendFork).not.toHaveBeenCalled();
  });

  it("rewinds before the message in a separate branch without sending or changing the source", async () => {
    const {hub, fork, sendOriginal, sendFork} = await renderWorkbench();
    fireEvent.click(screen.getByRole("button", { name: "Rewind before this message" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Rewind before this message" })).getByRole("button", { name: "Create branch" }));
    await waitFor(() => expect(hub.getSnapshot().activeActorId).toBe("fork"));
    expect(fork).toHaveBeenCalledWith({ atCpSeq: 6 });
    expect(sendOriginal).not.toHaveBeenCalled();
    expect(sendFork).not.toHaveBeenCalled();
  });

  it("copies only visible reply text and keeps the pin per conversation", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      await renderWorkbench();
      const footer = document.querySelector<HTMLElement>('[data-message-actions="assistant"]')!;
      fireEvent.click(within(footer).getByRole("button", { name: "Copy message" }));
      await within(footer).findByRole("button", { name: "Copied" });
      expect(writeText).toHaveBeenCalledWith("Here is the answer.");
      fireEvent.click(within(footer).getByRole("button", { name: "Pin message" }));
      expect(screen.getByText("Pinned messages · 1")).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem("duya.coding.message-pins:source")!)).toEqual(["reply-1"]);
      fireEvent.click(within(footer).getByRole("button", { name: "Unpin message" }));
      expect(screen.queryByText("Pinned messages · 1")).not.toBeInTheDocument();
    } finally {
      if (saved) Object.defineProperty(navigator, "clipboard", saved);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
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
