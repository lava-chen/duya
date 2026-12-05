import { describe, expect, it } from "vitest";
import { createInitialProjection, reduceSessionProjection } from "@duya/agent-coding/presentation";
import { CODING_PROTOCOL_ID, CODING_TRAITS, CONVERSATION_TRAIT_ID } from "../../../../../../../agents/coding/src/protocol.js";
import { DEFAULT_KEYBINDINGS } from "../../../keybindings.js";
import { createCodingTuiExtension } from "@duya/agent-coding/tui-extension";
import { createBuiltinTuiRegistry } from "../../../extensions/builtin/index.js";
import { renderTimelineLines } from "../components/timeline.js";
import { themeFor, resolveThemeName, stripAnsi, visibleWidth, wrapPlainText } from "../../../theme.js";
import { renderSessionView } from "./session.js";
import { renderSessionsView } from "./sessions.js";
import { renderSettingsView } from "./settings.js";

describe("TUI views, theme, and CJK width", () => {
  it("computes CJK cell widths and wraps Chinese text without splitting wide chars", () => {
    expect(visibleWidth("你好a")).toBe(5);
    const wrapped = wrapPlainText("你好世界test", 6);
    expect(wrapped).toEqual(["你好世", "界test"]);
    expect(resolveThemeName({ COLORFGBG: "0;15" })).toBe("light");
    expect(resolveThemeName({ DUYA_TUI_THEME: "dark", COLORFGBG: "0;15" })).toBe("dark");
  });

  it("renders conversation timeline, generic tool call, streaming text, steer prompt, and inline trap bar", () => {
    let proj = createInitialProjection("actor_12345678", "duya.chat/v1", "PARKED", [CONVERSATION_TRAIT_ID]);
    proj = reduceSessionProjection(proj, {
      type: "entries_synced",
      reply: {
        actor_id: "actor_12345678",
        cp_seq: 2,
        head_entry_id: "e2",
        base_entry_id: null,
        actor_last_entry_seq: 2,
        entries: [
          {
            actor_id: "actor_12345678",
            entry_id: "e1",
            entry_seq: 1,
            parent_id: null,
            kind: "conversation.user_msg",
            data: { kind: "conversation.user_msg", channelSeq: 1, content: [{ type: "text", text: "fix bug" }] },
            created_at_ms: 100,
          },
          {
            actor_id: "actor_12345678",
            entry_id: "e2",
            entry_seq: 2,
            parent_id: "e1",
            kind: "conversation.assistant_turn",
            data: {
              kind: "conversation.assistant_turn",
              sourceCallId: "c_prev",
              modelProfile: "default",
              stopReason: "tool_use",
              content: [
                {
                  type: "tool_use",
                  id: "t1",
                  name: "lookup",
                  input: { path: "/workspace/a.ts" },
                },
              ],
            },
            created_at_ms: 150,
          },
        ],
      },
    });
    proj = reduceSessionProjection(proj, {
      type: "delta",
      push: {
        frame: "push",
        kind: "delta",
        actor_id: "actor_12345678",
        call_id: "c_1",
        chunk_index: 0,
        data: { type: "text_delta", text: "Looking into it..." },
      },
    });
    proj = { ...proj, turnId: "t1", turnStatus: "waiting_for_actors", durableTurnSeen: true };
    proj = reduceSessionProjection(proj, {
      type: "traps_synced",
      traps: [
        {
          trap_id: "trap_99",
          actor_id: "actor_12345678",
          epoch: 1,
          effect_key: "k",
          request_hash: "h",
          kind: "capability",
          resource: "/process",
          action: "run",
          prompt: { command: "rm -rf /tmp/x" },
          status: "OPEN",
          decision: null,
          resolved_by: null,
          created_at_ms: 100,
          resolved_at_ms: null,
          consumed_at_ms: null,
        },
      ],
    });

    const out = stripAnsi(
      renderSessionView({
        projection: proj,
        sessions: [],
        input: "",
        scrollOffset: 0,
        rawMode: false,
        theme: "light",
        notice: null,
        cols: 100,
        rows: 24,
      }),
    );

    expect(out).toContain("duya.chat/v1");
    expect(out).toContain("light");
    expect(out).toContain("you  fix bug ");
    expect(out).toContain('> lookup {"path":"/workspace/a.ts"}');
    expect(out).toContain("Looking into it...");
    expect(out).toContain("TRAP APPROVAL (1): /process.run");
    expect(out).toContain("[y] Approve (/approve)");
    expect(out).toContain("STEER >");
  });

  it("keeps Coding turn records out of chat but exposes them in the raw inspector", () => {
    const projection = createInitialProjection("coding", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
    projection.entries = [
      {
        actor_id: "coding", entry_id: "e-msg", entry_seq: 97, parent_id: null, created_at_ms: 100,
        kind: "conversation.user_msg",
        data: { kind: "conversation.user_msg", content: [{ type: "text", text: "Visible chat message" }] },
      },
      {
        actor_id: "coding", entry_id: "e-status", entry_seq: 98, parent_id: "e-msg", created_at_ms: 101,
        kind: "coding.turn_state",
        data: { kind: "coding.turn_state", turnId: "t1", status: "waiting_for_actors" },
      },
    ];
    const registry = createBuiltinTuiRegistry([createCodingTuiExtension()]);
    const render = (rawMode: boolean) => stripAnsi(renderTimelineLines({
      projection, registry, rawMode, cols: 120, palette: themeFor("dark").palette,
    }).join("\n"));
    expect(render(false)).toContain("Visible chat message");
    expect(render(false)).not.toContain("coding.turn_state");
    expect(render(false)).not.toContain("#98");
    expect(render(true)).toContain("#98 coding.turn_state");
    expect(render(true)).toContain("waiting_for_actors");
  });

  it("shows Bash output without duplicating its inbox records in the conversation", () => {
    const projection = createInitialProjection("coding", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
    projection.entries = [
      {
        actor_id: "coding", entry_id: "e-bash", entry_seq: 10, parent_id: null, created_at_ms: 100,
        kind: "conversation.tool_result",
        data: {
          kind: "conversation.tool_result", toolCallId: "call-bash", toolName: "bash", ok: true,
          output: { exit_code: 0, stdout: "Bash output is visible" },
        },
      },
      {
        actor_id: "coding", entry_id: "e-inbox", entry_seq: 11, parent_id: "e-bash", created_at_ms: 101,
        kind: "coding.inbox.item",
        data: {
          kind: "coding.inbox.item", id: "bash:job-1", jobId: "job-1", source: "bash",
          status: "succeeded", label: "Bash job", detail: "Exit code 0", atMs: 101,
        },
      },
    ];
    const registry = createBuiltinTuiRegistry([createCodingTuiExtension()]);
    const render = (rawMode: boolean) => stripAnsi(renderTimelineLines({
      projection, registry, rawMode, cols: 120, palette: themeFor("dark").palette,
    }).join("\n"));

    expect(render(false)).toContain("Bash output is visible");
    expect(render(false)).not.toContain("coding.inbox.item");
    expect(render(false)).not.toContain("#11");
    expect(render(true)).toContain("#11 coding.inbox.item");
  });

  it("renders session picker, settings view, and Raw Inspector fallback for unknown protocols", () => {
    let proj = createInitialProjection("third_party_1", "custom.py/v1", "PARKED");
    proj = reduceSessionProjection(proj, {
      type: "entries_synced",
      reply: {
        actor_id: "third_party_1",
        cp_seq: 1,
        head_entry_id: "e_p",
        base_entry_id: null,
        actor_last_entry_seq: 1,
        entries: [
          {
            actor_id: "third_party_1",
            entry_id: "e_p",
            entry_seq: 1,
            parent_id: null,
            kind: "py.plan",
            data: { steps: ["a", "b"] },
            created_at_ms: 100,
          },
        ],
      },
    });

    const rawOut = stripAnsi(
      renderSessionView({
        projection: proj,
        sessions: [],
        input: "",
        scrollOffset: 0,
        rawMode: false,
        theme: "dark",
        notice: null,
        cols: 90,
        rows: 16,
      }),
    );
    expect(rawOut).toContain("#1 py.plan");
    expect(rawOut).toContain('{"steps":["a","b"]}');

    const sessionsOut = stripAnsi(
      renderSessionsView({
        projection: proj,
        sessions: [
          {
            actorId: "third_party_1",
            protocol: "custom.py/v1",
            status: "PARKED",
            title: null,
            workspace: "/tmp/ws",
            cpSeq: 1,
            parentActorId: null,
            forkedFromActorId: null,
            createdAtMs: 100,
            updatedAtMs: 200,
          },
        ],
        selectedSessionIdx: 0,
        input: "",
        rawMode: false,
        theme: "dark",
        notice: null,
        cols: 90,
        rows: 16,
      }),
    );
    expect(sessionsOut).toContain("Sessions");
    expect(sessionsOut).toContain("third_party_");
    expect(sessionsOut).toContain("/tmp/ws");

    const settingsOut = stripAnsi(
      renderSettingsView({
        projection: proj,
        sessions: [],
        keybindings: DEFAULT_KEYBINDINGS,
        profiles: [{ id: "default", protocol: "openai", upstreamModel: "gpt-4o" }],
        input: "",
        rawMode: false,
        theme: "dark",
        notice: null,
        cols: 90,
        rows: 20,
      }),
    );
    expect(settingsOut).toContain("Settings & Keybindings");
    expect(settingsOut).toContain("openai:gpt-4o");
    expect(settingsOut).toContain("Ctrl+S");
  });
});
