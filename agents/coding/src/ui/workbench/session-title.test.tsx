/** @vitest-environment jsdom */
import React from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionProjection } from "../../presentation/projection";
import type { CodingSessionSummary, ReadSession } from "../extensions/types";
import { type CodingTitles, titleFromEntries, useSessionTitles } from "./session-title";

afterEach(() => {
  cleanup();
});

function summary(actorId: string, overrides: Partial<CodingSessionSummary> = {}): CodingSessionSummary {
  return {
    actorId,
    protocol: "duya.coding/v1",
    traits: ["duya.conversation/v1"],
    status: "PARKED",
    title: null,
    workspace: "/repo",
    cpSeq: 1,
    parentActorId: null,
    forkedFromActorId: null,
    createdAtMs: 1,
    updatedAtMs: 2,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useSessionTitles", () => {
  it("extracts titles from user message entries", () => {
    const entries: SessionProjection["entries"] = [
      {
        actor_id: "a",
        entry_id: "1",
        entry_seq: 1,
        parent_id: null,
        created_at_ms: 1,
        kind: "conversation.assistant_turn",
        data: { content: [{ type: "text", text: "Ignore assistant" }] },
      },
      {
        actor_id: "a",
        entry_id: "2",
        entry_seq: 2,
        parent_id: "1",
        created_at_ms: 2,
        kind: "conversation.user_msg",
        data: { content: [{ type: "text", text: "First line title\nSecond line" }] },
      },
    ];
    expect(titleFromEntries(entries)).toBe("First line title");
  });

  it("waits for coding-title-list before calling fallback and uses previewTitle instead of readSession", async () => {
    const listDeferred = deferred<Record<string, string>>();
    const request = vi.fn(() => listDeferred.promise);
    const previewTitle = vi.fn(async (actorId: string) => `Preview for ${actorId}`);
    const readSession = vi.fn<ReadSession>(async () => {
      throw new Error("readSession should not be called when previewTitle is available");
    });

    const sessions = [summary("wait-saved"), summary("wait-fallback")];
    const hostTitles: NonNullable<React.ContextType<typeof CodingTitles>> = {
      request,
      revision: 0,
      changed: () => {},
      previewTitle,
    };

    const { result } = renderHook(() => useSessionTitles(sessions, null, readSession, hostTitles));

    expect(request).toHaveBeenCalledWith("coding-title-list", ["wait-fallback", "wait-saved"]);
    expect(previewTitle).not.toHaveBeenCalled();
    expect(readSession).not.toHaveBeenCalled();

    await act(async () => {
      listDeferred.resolve({ "wait-saved": "Saved Host Title" });
      await listDeferred.promise;
    });

    await waitFor(() => {
      expect(result.current.map(row => row.title)).toEqual(["Saved Host Title", "Preview for wait-fallback"]);
    });
    expect(previewTitle).toHaveBeenCalledTimes(1);
    expect(previewTitle).toHaveBeenCalledWith("wait-fallback");
    expect(readSession).not.toHaveBeenCalled();
  });

  it("unblocks fallback derivation when coding-title-list rejects", async () => {
    const request = vi.fn(async () => {
      throw new Error("unsupported");
    });
    const previewTitle = vi.fn(async () => "Recovered title");
    const sessions = [summary("reject-fallback")];
    const hostTitles: NonNullable<React.ContextType<typeof CodingTitles>> = {
      request,
      revision: 0,
      changed: () => {},
      previewTitle,
    };

    const { result } = renderHook(() => useSessionTitles(sessions, null, undefined, hostTitles));

    await waitFor(() => {
      expect(result.current[0]?.title).toBe("Recovered title");
    });
    expect(previewTitle).toHaveBeenCalledTimes(1);
  });

  it("serves cached saved and derived titles synchronously on remount and clears deleted saved titles", async () => {
    const firstList = vi.fn(async () => ({ "cache-saved": "Cached Saved Title" }));
    const previewTitle = vi.fn(async (actorId: string) => actorId === "cache-derived" ? "Cached Derived Title" : undefined);
    const sessions = [summary("cache-saved", { cpSeq: 3 }), summary("cache-derived", { cpSeq: 5 })];

    const first = renderHook(() => useSessionTitles(sessions, null, undefined, {
      request: firstList,
      revision: 0,
      changed: () => {},
      previewTitle,
    }));

    await waitFor(() => {
      expect(first.result.current.map(row => row.title)).toEqual(["Cached Saved Title", "Cached Derived Title"]);
    });
    first.unmount();

    const secondDeferred = deferred<Record<string, string>>();
    const secondList = vi.fn(() => secondDeferred.promise);
    const secondPreview = vi.fn(async (actorId: string) => actorId === "cache-saved" ? "Fallback After Delete" : "Should Not Refetch");

    const second = renderHook(() => useSessionTitles(sessions, null, undefined, {
      request: secondList,
      revision: 0,
      changed: () => {},
      previewTitle: secondPreview,
    }));

    // Frame 0 on remount shows cached titles immediately before the refresh RPC resolves.
    expect(second.result.current.map(row => row.title)).toEqual(["Cached Saved Title", "Cached Derived Title"]);
    expect(secondPreview).not.toHaveBeenCalled();

    // Deleting the saved title on the host removes it from cache and triggers fallback derivation.
    await act(async () => {
      secondDeferred.resolve({});
      await secondDeferred.promise;
    });

    await waitFor(() => {
      expect(second.result.current.map(row => row.title)).toEqual(["Fallback After Delete", "Cached Derived Title"]);
    });
    expect(secondPreview).toHaveBeenCalledTimes(1);
    expect(secondPreview).toHaveBeenCalledWith("cache-saved");
  });
});
