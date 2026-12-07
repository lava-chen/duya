import { describe, expect, it } from "vitest";
import type { CodingSessionSummary as SessionSummary } from "../../extensions/types";
import {
  buildSessionGroups, isUnread, recencyBucket, statusBucket,
  type SessionViewState,
} from "./session-view-state";

const NOW = new Date("2026-12-04T12:00:00").getTime();
const DAY = 86_400_000;

function session(overrides: Partial<SessionSummary> & { actorId: string }): SessionSummary {
  return {
    protocol: "duya.coding/v1",
    traits: [],
    status: "ACTIVE",
    title: overrides.actorId,
    workspace: "/repo/duya",
    cpSeq: 0,
    parentActorId: null,
    forkedFromActorId: null,
    createdAtMs: NOW - DAY,
    updatedAtMs: NOW - 60_000,
    ...overrides,
  };
}

const base: SessionViewState = {
  groupBy: "workspace",
  sortBy: "updated",
  groupSort: "updated",
  statusFilter: [],
  workspaceFilter: [],
  showSubagents: true,
  showEnded: true,
  showArchived: false,
  searchOpen: false,
  query: "",
  collapsedGroups: [],
  expandedGroups: [],
  archived: [],
  readAt: {},
  readAllAt: 0,
};

const options = { now: NOW, titleOf: (item: SessionSummary) => item.title ?? "" };

describe("statusBucket", () => {
  it("maps actor status onto the sidebar buckets", () => {
    expect(statusBucket(session({ actorId: "a", status: "ACTIVE" }))).toBe("idle");
    expect(statusBucket(session({ actorId: "a", status: "FAILED" }))).toBe("failed");
    expect(statusBucket(session({ actorId: "a", status: "PARKED" }))).toBe("idle");
    expect(statusBucket(session({ actorId: "a", status: "CREATED" }))).toBe("draft");
    expect(statusBucket(session({ actorId: "a", status: "TERMINATED" }))).toBe("ended");
  });

  it("uses the turn phase rather than inferring work from an active lease", () => {
    expect(statusBucket(session({ actorId: "background", activity: "running" }))).toBe("running");
    expect(statusBucket(session({ actorId: "paused", status: "PARKED", activity: "waiting" }))).toBe("waiting");
    expect(statusBucket(session({ actorId: "ended", status: "TERMINATED", activity: "running" }))).toBe("ended");
  });
});

describe("recencyBucket", () => {
  it("splits today, yesterday, this week and older", () => {
    expect(recencyBucket(NOW, NOW)).toBe("today");
    expect(recencyBucket(NOW - DAY, NOW)).toBe("yesterday");
    expect(recencyBucket(NOW - 3 * DAY, NOW)).toBe("week");
    expect(recencyBucket(NOW - 30 * DAY, NOW)).toBe("older");
  });
});

describe("buildSessionGroups", () => {
  const sessions = [
    session({ actorId: "a", activity: "running", workspace: "/repo/duya", updatedAtMs: NOW - 60_000 }),
    session({ actorId: "b", workspace: "/repo/duya", updatedAtMs: NOW - 120_000, status: "FAILED" }),
    session({ actorId: "c", workspace: "/repo/notes", updatedAtMs: NOW - 3 * DAY, status: "TERMINATED" }),
    session({ actorId: "d", workspace: "/repo/duya", parentActorId: "a", updatedAtMs: NOW - 30_000 }),
  ];

  it("groups by workspace and sorts items by recency", () => {
    const groups = buildSessionGroups(sessions, base, options);
    expect(groups.map((group) => group.value)).toEqual(["/repo/duya", "/repo/notes"]);
    expect(groups[0]?.items.map((item) => item.actorId)).toEqual(["d", "a", "b"]);
  });

  it("keeps recency groups in scale order regardless of group sort", () => {
    const groups = buildSessionGroups(sessions, { ...base, groupBy: "recency", groupSort: "name" }, options);
    expect(groups.map((group) => group.value)).toEqual(["today", "week"]);
  });

  it("orders status groups by urgency", () => {
    const groups = buildSessionGroups(sessions, { ...base, groupBy: "status" }, options);
    expect(groups.map((group) => group.value)).toEqual(["running", "failed", "idle", "ended"]);
  });

  it("hides sub-agent and ended sessions when the display toggles are off", () => {
    const groups = buildSessionGroups(sessions, { ...base, showSubagents: false, showEnded: false }, options);
    expect(groups.flatMap((group) => group.items.map((item) => item.actorId))).toEqual(["a", "b"]);
  });

  it("applies status and workspace filters together", () => {
    const groups = buildSessionGroups(
      sessions,
      { ...base, statusFilter: ["failed"], workspaceFilter: ["/repo/duya"] },
      options,
    );
    expect(groups.flatMap((group) => group.items.map((item) => item.actorId))).toEqual(["b"]);
  });

  it("hides archived sessions until the archived toggle is on", () => {
    const archived = { ...base, archived: ["a"] };
    expect(buildSessionGroups(sessions, archived, options).flatMap((group) => group.items.map((item) => item.actorId)))
      .not.toContain("a");
    const shown = { ...archived, showArchived: true };
    expect(buildSessionGroups(sessions, shown, options).flatMap((group) => group.items.map((item) => item.actorId)))
      .toContain("a");
  });

  it("matches the search query against the visible title", () => {
    const groups = buildSessionGroups(sessions, { ...base, query: "NOTES" }, options);
    expect(groups.flatMap((group) => group.items.map((item) => item.actorId))).toEqual(["c"]);
  });

  it("sorts items by title when asked", () => {
    const groups = buildSessionGroups(sessions, { ...base, sortBy: "title" }, options);
    expect(groups[0]?.items.map((item) => item.actorId)).toEqual(["a", "b", "d"]);
  });
});

describe("isUnread", () => {
  it("never marks the active session unread", () => {
    expect(isUnread(session({ actorId: "a" }), base, "a")).toBe(false);
  });

  it("compares against the per-session stamp and the mark-all watermark", () => {
    const item = session({ actorId: "a", updatedAtMs: NOW });
    expect(isUnread(item, base, null)).toBe(true);
    expect(isUnread(item, { ...base, readAt: { a: NOW } }, null)).toBe(false);
    expect(isUnread(item, { ...base, readAllAt: NOW }, null)).toBe(false);
  });
});
