/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { afterEach, expect, it } from "vitest";
import { ActorModelContext } from "./actor-model-context.js";

afterEach(cleanup);

it("expands model usage, request fragments and original message Entries in Actor diagnostics", async () => {
  const entries: StateEntryRecord[] = [];
  function append(entry_id: string, kind: string, data: StateEntryRecord["data"]) {
    entries.push({ actor_id: "actor", entry_id, kind, data, entry_seq: entries.length + 1,
      parent_id: entries.at(-1)?.entry_id ?? null, created_at_ms: 0 });
  }
  append("user", "conversation.user_msg", { content: [{ type: "text", text: "Original message" }] });
  append("system", "coding.context_content", { hash: "system-hash", json: JSON.stringify({ text: "Stored system prompt" }) });
  append("envelope", "coding.context_content", { hash: "envelope-hash", json: '{"role":"user"}' });
  append("group", "coding.context_content", {
    hash: "group-hash",
    json: JSON.stringify([{ envelope: "envelope-hash", content: [{ hash: "user-hash", entryId: "user", blockIndex: 0 }] }]),
  });
  append("request", "coding.model_request", {
    profile: "default", purpose: "turn", estimates: { inputTokens: 20 },
    parts: { system: ["system-hash"], messageGroups: ["group-hash"] },
  });
  append("assistant", "conversation.assistant_turn", { modelRequestId: "request", usage: { cacheReadTokens: 12 } });
  render(<ActorModelContext entries={entries} zh={false} />);
  expect(screen.queryByText("Original message")).toBeNull();
  fireEvent.click(screen.getByText("Model context"));
  fireEvent.click(await screen.findByText(/default · turn · 20 estimated tokens/));
  expect(await screen.findByText(/"cacheReadTokens": 12/)).toBeTruthy();
  fireEvent.click(screen.getByText("System instructions"));
  fireEvent.click(await screen.findByText("system-hash"));
  expect(await screen.findByText(/Stored system prompt/)).toBeTruthy();
  fireEvent.click(screen.getByText("Messages"));
  fireEvent.click(await screen.findByText("Message group 1"));
  fireEvent.click(await screen.findByText("1 · user"));
  fireEvent.click(await screen.findByText("Entry user"));
  expect(await screen.findByText(/Original message/)).toBeTruthy();
});
