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

async function renderWorkbench({ running = false, stillActive = false, forkError = false, rewindError = false, sendError = false } = {}) {
  let current: SessionProjection = {
    ...createInitialProjection("source", CODING_PROTOCOL_ID, running || stillActive ? "ACTIVE" : "PARKED", [CONVERSATION_TRAIT_ID]),
    running, turnStatus: running ? "streaming" : "completed", durableTurnSeen: true,
    cpSeq: 12, entries: [message("older"), message("keep the original", 6, "source", "turn-1"), message("inherited", 3, "parent"),
      { actor_id: "source", entry_id: "reply-1", parent_id: null, entry_seq: 2, created_at_ms: 0,
        kind: "conversation.assistant_turn", data: { turnId: "turn-1", stopReason: "end_turn", forkCheckpoint: 9,
          content: [{ type: "text", text: "Here is the answer." }] } }],
  };
  const listeners = new Set<() => void>();
  const child = createInitialProjection("fork", CODING_PROTOCOL_ID);
  const fork = vi.fn<OpenSessionHandle<SessionProjection>["fork"]>().mockImplementation(async () => {
    if (forkError) throw new Error("unavailable");
    return { actor_id: "fork", status: "CREATED", cp_seq: 1 };
  });
  const rewind = vi.fn<NonNullable<OpenSessionHandle<SessionProjection>["rewind"]>>().mockImplementation(async opts => {
    if (rewindError) throw new Error("rewind failed");
    current = {
      ...current,
      status: "PARKED",
      cpSeq: current.cpSeq + 1,
      entries: current.entries.slice(0, 1),
      turnId: null,
      turnStatus: "idle",
      durableTurnSeen: false,
    };
    for (const listener of listeners) listener();
    return {
      actor_id: "source",
      status: "PARKED",
      cp_seq: current.cpSeq,
      rewound_to_cp_seq: opts.toCpSeq,
      head_entry_id: current.entries.at(-1)?.entry_id ?? null,
      base_entry_id: null,
      journal_seq: 10,
    };
  });
  const sendOriginal = vi.fn().mockImplementation(async () => {
    if (sendError) throw new Error("send failed");
    return { seq: 2, actor_woken: true };
  });
  const sendFork = vi.fn().mockResolvedValue({ seq: 1, actor_woken: true });
  const hub = fixtureSessionHub(actorId => ({
    actorId,
    store: actorId === "source"
      ? {
          getSnapshot: () => current,
          subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        }
      : { getSnapshot: () => child, subscribe: () => () => {} },
    fork,
    rewind,
    send: actorId === "source" ? sendOriginal : sendFork,
  }));
  await hub.openOrFocus("source");
  render(<UiShellHost activated={activateUi({})} hub={hub} />);
  return { current: () => current, hub, fork, rewind, sendOriginal, sendFork };
}

describe("Coding conversation inline edit and fork", () => {
  it.each([false, true])("forks from a settled head without sending (before idle park: %s)", async stillActive => {
    const { hub, fork, rewind, sendOriginal, sendFork } = await renderWorkbench({ stillActive });
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Fork conversation" }));
    const dialog = await screen.findByRole("dialog", { name: "Fork conversation" });
    expect(dialog).toHaveTextContent("original conversation and workspace files stay unchanged");
    fireEvent.click(within(dialog).getByRole("button", { name: "Create branch" }));
    await waitFor(() => expect(hub.getSnapshot().activeActorId).toBe("fork"));
    expect(fork).toHaveBeenCalledExactlyOnceWith({ atCpSeq: 12 });
    expect(rewind).not.toHaveBeenCalled();
    expect(sendOriginal).not.toHaveBeenCalled();
    expect(sendFork).not.toHaveBeenCalled();
  });

  it("shows only Copy and Edit under user messages, and Copy, Fork, Pin under assistant messages", async () => {
    await renderWorkbench();
    const userFooters = Array.from(document.querySelectorAll<HTMLElement>('[data-message-actions="user"]'));
    expect(userFooters.length).toBeGreaterThan(0);
    for (const footer of userFooters) {
      expect(within(footer).queryByRole("button", { name: "Fork from here" })).not.toBeInTheDocument();
      expect(within(footer).queryByRole("button", { name: /Rewind/i })).not.toBeInTheDocument();
    }
    const editableUserFooter = userFooters.find(f => within(f).queryByRole("button", { name: "Edit message" }))!;
    expect(editableUserFooter).toBeTruthy();
    expect(within(editableUserFooter).getByRole("button", { name: "Copy message" })).toBeInTheDocument();
    expect(within(editableUserFooter).getAllByRole("button")).toHaveLength(2);

    const assistantFooter = document.querySelector<HTMLElement>('[data-message-actions="assistant"]')!;
    expect(within(assistantFooter).getByRole("button", { name: "Fork from here" })).toBeInTheDocument();
    expect(within(assistantFooter).getByRole("button", { name: "Copy message" })).toBeInTheDocument();
    expect(within(assistantFooter).getByRole("button", { name: "Pin message" })).toBeInTheDocument();
  });

  it("edits a user message inline, rewinds in place, and sends on the same session without forking", async () => {
    const { hub, fork, rewind, sendOriginal, sendFork } = await renderWorkbench();
    const buttons = screen.getAllByRole("button", { name: "Edit message" });
    expect(buttons).toHaveLength(1); // No guessed checkpoint for legacy or inherited history.
    fireEvent.click(buttons[0]!);

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const editor = screen.getByRole("textbox", { name: "Edit message" });
    expect(editor).toHaveValue("keep the original");
    expect(screen.queryByText(/files unchanged/i)).not.toBeInTheDocument();

    const sendBtn = within(editor.closest("form")!).getByRole("button", { name: "Send" });
    expect(sendBtn).toBeEnabled();

    fireEvent.change(editor, { target: { value: "   " } });
    expect(sendBtn).toBeDisabled();

    fireEvent.change(editor, { target: { value: "replacement" } });
    expect(sendBtn).toBeEnabled();
    fireEvent.click(sendBtn);

    await waitFor(() => expect(sendOriginal).toHaveBeenCalledWith(
      encodeCodingInput("replacement"),
      expect.stringMatching(/^coding-edit:keep the original:.*:send$/),
    ));
    expect(rewind).toHaveBeenCalledWith({
      toCpSeq: 6,
      expectedCheckpointSeq: 12,
      idempotencyKey: expect.stringMatching(/^coding-edit:keep the original:/),
    });
    expect(fork).not.toHaveBeenCalled();
    expect(sendFork).not.toHaveBeenCalled();
    expect(hub.getSnapshot().activeActorId).toBe("source");
  });

  it("allows resending the same prompt unchanged via inline edit", async () => {
    const { rewind, sendOriginal } = await renderWorkbench();
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    const sendButtons = screen.getAllByRole("button", { name: "Send" });
    // First Send button inside the inline editor form.
    const inlineForm = screen.getByRole("textbox", { name: "Edit message" }).closest("form")!;
    fireEvent.click(within(inlineForm).getByRole("button", { name: "Send" }));

    await waitFor(() => expect(sendOriginal).toHaveBeenCalledWith(
      encodeCodingInput("keep the original"),
      expect.stringMatching(/^coding-edit:keep the original:.*:send$/),
    ));
    expect(rewind).toHaveBeenCalledOnce();
    expect(sendButtons.length).toBeGreaterThanOrEqual(1);
  });

  it("restores the revised text into the bottom composer if send fails after inline-edit rewind", async () => {
    const { hub, rewind, sendOriginal } = await renderWorkbench({ sendError: true });
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    const editor = screen.getByRole("textbox", { name: "Edit message" });
    const inlineForm = editor.closest("form")!;
    fireEvent.change(editor, { target: { value: "replacement draft" } });
    fireEvent.click(within(inlineForm).getByRole("button", { name: "Send" }));

    await waitFor(() => expect(sendOriginal).toHaveBeenCalledOnce());
    expect(rewind).toHaveBeenCalledOnce();
    expect(hub.getSnapshot().activeActorId).toBe("source");
    expect(await screen.findByRole("alert")).toHaveTextContent("draft is restored in the input");
    expect(screen.getByRole("textbox", { name: "Message input" })).toHaveValue("replacement draft");
  });

  it("offers Edit last message in the conversation menu and enters inline edit", async () => {
    await renderWorkbench();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit last message" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Edit message" })).toHaveValue("keep the original");
  });

  it("forks from the marked completed assistant turn", async () => {
    const { hub, fork, rewind, sendFork } = await renderWorkbench();
    const footer = document.querySelector<HTMLElement>('[data-message-actions="assistant"]')!;
    fireEvent.click(within(footer).getByRole("button", { name: "Fork from here" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Fork conversation" })).getByRole("button", { name: "Create branch" }));
    await waitFor(() => expect(hub.getSnapshot().activeActorId).toBe("fork"));
    expect(fork).toHaveBeenCalledExactlyOnceWith({ atCpSeq: 9 });
    expect(rewind).not.toHaveBeenCalled();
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
    const { fork, hub, sendOriginal, sendFork } = await renderWorkbench({ forkError: true });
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

  it("does not allow edit or branches from an active conversation", async () => {
    const { fork, rewind } = await renderWorkbench({ running: true });
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Fork conversation" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Edit last message" })).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent("Available when the current turn finishes");
    expect(screen.queryByRole("button", { name: "Edit message" })).not.toBeInTheDocument();
    expect(fork).not.toHaveBeenCalled();
    expect(rewind).not.toHaveBeenCalled();
  });
});
