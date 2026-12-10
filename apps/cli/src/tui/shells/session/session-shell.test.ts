import { expect, it, vi } from "vitest";
import { createInitialProjection, reduceSessionProjection } from "@duya/agent-coding/presentation";
import { CONVERSATION_TRAIT_ID } from "../../../../../../agents/coding/src/protocol.js";
import { EditorBuffer, composeGrid, type StyledLine } from "../../engine/index.js";
import type { TuiController } from "./controller.js";
import { SessionShell } from "./session-shell.js";

const TEST_PROTOCOL_ID = "duya.chat/v1";
const TEST_TRAITS = [CONVERSATION_TRAIT_ID];

const text = (lines: readonly StyledLine[]) => lines.flatMap((line) => line.spans.map((span) => span.text)).join('');

it("renders semantic Markdown, resizes, commits once and clears a switched session", () => {
  let snap = createInitialProjection('actor', TEST_PROTOCOL_ID, 'ACTIVE', TEST_TRAITS);
  snap.entries = [
    { actor_id: 'actor', entry_id: 'message', entry_seq: 1, parent_id: null, kind: 'conversation.assistant_turn', created_at_ms: 0,
      data: { kind: 'conversation.assistant_turn', sourceCallId: 'call', modelProfile: 'test', stopReason: 'end_turn', content: [{ type: 'text', text: '# Title\n\n**bold** 与 中文\n\n> quote' }] } },
  ];
  const ui = { theme: 'dark', rawMode: false, scrollOffset: 0, view: 'session', activeModel: 'openai:gpt-5' };
  const controller = { getUiState: () => ui, getActiveSession: () => ({ actorId: snap.actorId, store: { getSnapshot: () => snap } }), getSessionValue: (id: string) => id === "reasoning-effort" ? "high" : undefined, getSessions: () => [], getSlashMenu: () => undefined, setScrollLimit: vi.fn(), editor: new EditorBuffer() } as unknown as TuiController;
  const shell = new SessionShell(controller);
  try {
    const first = shell.render(80, 24, true, true);
    expect(text(first.lines)).toContain('openai:gpt-5 · effort high');
    expect(text(first.lines)).toContain('Title'); expect(text(first.lines)).not.toContain('**bold**');
    expect(first.lines.flatMap((line) => line.spans).some((span) => span.text === 'bold' && span.style?.bold)).toBe(true);
    const resized = shell.render(40, 24, true, true);
    expect(composeGrid(40, resized.lines, shell.theme).cells).toHaveLength(resized.lines.length);
    snap = createInitialProjection('empty', TEST_PROTOCOL_ID, 'ACTIVE', TEST_TRAITS);
    expect(text(shell.render(40, 24, true, true).lines)).not.toContain('Title');
    snap = { ...snap, actorId: 'inline', entries: [{ actor_id: 'inline', entry_id: 'inline-message', entry_seq: 1, parent_id: null, kind: 'conversation.assistant_turn', created_at_ms: 0,
      data: { kind: 'conversation.assistant_turn', sourceCallId: 'call', modelProfile: 'test', stopReason: 'end_turn', content: [{ type: 'text', text: '**committed once**' }] } }] };
    expect(text(shell.render(40, 24, true, false).history)).toContain('committed once');
    expect(shell.render(40, 24, true, false).history).toEqual([]);
  } finally { shell.dispose(); }
});

it('updates immutable stream projections and drops cancelled stream content', () => {
  let snap = createInitialProjection('actor', TEST_PROTOCOL_ID, 'ACTIVE', TEST_TRAITS);
  const ui = { theme: 'dark', rawMode: false, scrollOffset: 0, view: 'session' };
  const controller = { getUiState: () => ui, getActiveSession: () => ({ actorId: snap.actorId, store: { getSnapshot: () => snap } }), getSessionValue: () => undefined, getSessions: () => [], getSlashMenu: () => undefined, setScrollLimit: vi.fn(), editor: new EditorBuffer() } as unknown as TuiController;
  const shell = new SessionShell(controller);
  const stream = (value: string, chunk: number) => {
    snap = { ...snap, ephemeralByCallId: { call: { callId: 'call', actorId: 'actor', kind: 'model', text: value, thinking: '', toolCalls: {}, stdout: '', stderr: '', rawChunks: [], lastChunkIndex: chunk } } };
  };
  try {
    stream('# heading\n\nfirst\n\nsecond\n\nlast', 0);
    expect(text(shell.render(40, 24, true, true).lines)).toContain('last');
    expect(text(shell.render(40, 24, true, true).lines)).toContain('last');
    stream('# heading\n\nfirst\n\nsecond\n\nnext', 1);
    const updated = text(shell.render(40, 24, true, true).lines);
    expect(updated).toContain('next'); expect(updated).not.toContain('last');
    snap = { ...snap, ephemeralByCallId: {} };
    expect(text(shell.render(40, 24, true, true).lines)).not.toContain('heading');
  } finally { shell.dispose(); }
});

it('resolves file links against the active session workspace when switching projects', () => {
  let snap = createInitialProjection('actor', TEST_PROTOCOL_ID, 'ACTIVE', TEST_TRAITS);
  snap.entries = [{ actor_id: 'actor', entry_id: 'entry', entry_seq: 1, parent_id: null, kind: 'conversation.assistant_turn', created_at_ms: 0,
    data: { kind: 'conversation.assistant_turn', sourceCallId: 'call', modelProfile: 'test', stopReason: 'end_turn', content: [{ type: 'text', text: '[config](src/a.ts:12)' }] } }];
  let workspace = '/tmp/first-project';
  const controller = { getUiState: () => ({ theme: 'dark', rawMode: false, scrollOffset: 0, view: 'session' }), getActiveSession: () => ({ actorId: snap.actorId, store: { getSnapshot: () => snap } }), getSessionValue: () => undefined, getSessions: () => [{ actorId: snap.actorId, workspace }], getSlashMenu: () => undefined, setScrollLimit: vi.fn(), editor: new EditorBuffer() } as unknown as TuiController;
  const shell = new SessionShell(controller, undefined, { cwd: '/tmp/initial', hyperlinks: true });
  try {
    const links = () => shell.render(80, 24, true, true).lines.flatMap((line) => line.spans).filter((span) => span.href);
    expect(links()[0].href).toBe('file:///tmp/first-project/src/a.ts#L12');
    workspace = '/tmp/second-project';
    expect(links()[0].href).toBe('file:///tmp/second-project/src/a.ts#L12');
  } finally { shell.dispose(); }
});

it('degrades to raw rendering when no protocol plugin is loaded and traits is empty', () => {
  const snap = createInitialProjection('actor', 'unloaded.agent/v1', 'ACTIVE', []);
  snap.entries = [{ actor_id: 'actor', entry_id: 'entry_1', entry_seq: 1, parent_id: null, kind: 'conversation.assistant_turn', created_at_ms: 0,
    data: { kind: 'conversation.assistant_turn', sourceCallId: 'call', modelProfile: 'test', stopReason: 'end_turn', content: [{ type: 'text', text: 'raw fallback' }] } }];
  const ui = { theme: 'dark', rawMode: false, scrollOffset: 0, view: 'session' };
  const controller = { getUiState: () => ui, getActiveSession: () => ({ actorId: snap.actorId, store: { getSnapshot: () => snap } }), getSessionValue: () => undefined, getSessions: () => [], getSlashMenu: () => undefined, setScrollLimit: vi.fn(), editor: new EditorBuffer() } as unknown as TuiController;
  const shell = new SessionShell(controller);
  try {
    const rendered = text(shell.render(80, 24, true, true).lines);
    expect(rendered).toContain('#1 conversation.assistant_turn');
  } finally { shell.dispose(); }
});


it("shows a keyboard-only cancel hint while the active turn is running", () => {
  const snap = { ...createInitialProjection("actor", TEST_PROTOCOL_ID, "ACTIVE", TEST_TRAITS),
    turnStatus: "waiting_for_actors" as const, durableTurnSeen: true, turnId: "t1" };
  const controller = {
    getUiState: () => ({ theme: "dark", rawMode: false, scrollOffset: 0, view: "session" }),
    getActiveSession: () => ({ actorId: snap.actorId, store: { getSnapshot: () => snap, activity: () => "running" } }),
    getSessionValue: () => undefined, getSessions: () => [], getSlashMenu: () => undefined, setScrollLimit: vi.fn(), editor: new EditorBuffer(),
  } as unknown as TuiController;
  const shell = new SessionShell(controller);
  try {
    const footer = shell.render(40, 24, true, true).lines.at(-1)!;
    expect(text([footer])).toContain("Esc to cancel");
    expect(footer.spans.some(span => span.hit?.id === "cancel")).toBe(false);
    expect(text([footer])).not.toContain("[Cancel]");
  } finally { shell.dispose(); }
});

it("shows context from the session projection in the built-in footer, even without a UI extension", () => {
  let snap = createInitialProjection("actor", TEST_PROTOCOL_ID, "ACTIVE", TEST_TRAITS);
  const controller = {
    getUiState: () => ({ theme: "dark", rawMode: false, scrollOffset: 0, view: "session", activeModel: "openai:gpt-5" }),
    getActiveSession: () => ({ actorId: snap.actorId, store: { getSnapshot: () => snap }, environment: { profile: "workspace" } }),
    getSessionValue: () => undefined, getSessions: () => [], getSlashMenu: () => undefined, setScrollLimit: vi.fn(), editor: new EditorBuffer(),
  } as unknown as TuiController;
  const shell = new SessionShell(controller);
  const footer = (width: number) => text([shell.render(width, 24, true, true).lines.at(-1)!]);
  const append = (seq: number, payload: { usage?: { inputTokens: number }; codingContext?: { messages: number; window: number } }) => {
    snap = reduceSessionProjection(snap, {
      type: "entries_synced",
      reply: { actor_id: "actor", head_entry_id: `e${seq}`, base_entry_id: null, cp_seq: seq, actor_last_entry_seq: seq,
        entries: [{
          actor_id: "actor", entry_id: `e${seq}`, entry_seq: seq, parent_id: null, created_at_ms: 1,
          kind: "conversation.assistant_turn", data: { kind: "conversation.assistant_turn", content: [], ...payload },
        }],
      },
    });
  };
  try {
    expect(footer(80)).toContain("Ctx —");
    expect(footer(80)).not.toMatch(/workspace|bwrap|Ctrl\+S|Ctrl\+O/);
    append(1, { usage: { inputTokens: 16000 }, codingContext: { messages: 15000, window: 128000 } });
    expect(footer(80)).toContain("Ctx 16K/128K 13%");
    expect(footer(40)).toContain("Ctx 13%");
    expect(footer(40).length).toBeLessThanOrEqual(40);
    append(2, { codingContext: { messages: 32000, window: 128000 } });
    expect(footer(80)).toContain("Ctx ~32K/128K 25%");
    append(3, { usage: { inputTokens: 2500 } });
    expect(footer(80)).toContain("Ctx 2.5K");
    expect(footer(80)).not.toContain("%");
  } finally { shell.dispose(); }
});
