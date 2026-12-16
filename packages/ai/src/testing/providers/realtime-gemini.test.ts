import { expect, test } from "vitest";
import { createGeminiLiveAdapter } from "../../providers/google/realtime.js";

class FakeSocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  sent: unknown[] = [];
  closeCount = 0;
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.closeCount++; this.readyState = 3; }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  server(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
}
function fixture() {
  const socket = new FakeSocket();
  const adapter = createGeminiLiveAdapter({ apiKey: "fixture", connect: url => {
    expect(new URL(url).hostname).toBe("generativelanguage.googleapis.com");
    expect(new URL(url).searchParams.get("key")).toBe("fixture");
    return socket as unknown as WebSocket;
  } });
  return { socket, adapter };
}
test("waits for setup and exchanges audio, JPEG, and text", async () => {
  const { socket, adapter } = fixture();
  const pending = adapter.open({ modelId: "gemini-live" });
  socket.open();
  expect(socket.sent).toEqual([expect.objectContaining({ setup: expect.objectContaining({ model: "models/gemini-live" }) })]);
  socket.server({ setupComplete: {} });
  const session = await pending;
  await session.send({ type: "audio", pcm16le: new Uint8Array([1,2]) });
  await session.send({ type: "frame", mimeType: "image/jpeg", bytes: new Uint8Array([1,2]) });
  await expect(session.send({ type: "frame", mimeType: "image/jpeg", bytes: new Uint8Array([1]) })).rejects.toThrow("1 FPS");
  await session.send({ type: "text", text: "hello" });
  expect(socket.sent.slice(1)).toEqual([
    { realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AQI=" } } },
    { realtimeInput: { video: { mimeType: "image/jpeg", data: "AQI=" } } },
    { realtimeInput: { text: "hello" } },
  ]);
  const events = session.events()[Symbol.asyncIterator]();
  socket.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQI=" } }] } } });
  expect(await events.next()).toEqual({ done: false, value: { type: "audio", sampleRate: 24000, pcm16le: Buffer.from([1,2]) } });
  await session.close();
  expect((await events.next()).done).toBe(true);
  expect(socket.closeCount).toBe(1);
});
test("barge-in evicts queued audio, abort sanitizes and ends the stream", async () => {
  const { socket, adapter } = fixture();
  const abort = new AbortController();
  const pending = adapter.open({ modelId: "gemini-live", signal: abort.signal });
  socket.open(); socket.server({ setupComplete: {} });
  const session = await pending;
  expect(session.capabilities).toMatchObject({ manualInterruption: false, resumption: false });
  socket.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQI=" } }] } } });
  socket.server({ serverContent: { interrupted: true } });
  const it = session.events()[Symbol.asyncIterator]();
  expect((await it.next()).value).toEqual({ type: "interrupted" });
  abort.abort();
  await expect(it.next()).rejects.toThrow("cancelled");
  expect(socket.closeCount).toBe(1);
});
test("redacts rejected provider payloads and closes the socket", async () => {
  const { socket, adapter } = fixture();
  const pending = adapter.open({ modelId: "gemini-live" });
  socket.open();
  socket.server({ error: { message: "sensitive provider text" } });
  await expect(pending).rejects.toThrow(/^Gemini Live returned an invalid or rejected message$/);
  expect(socket.closeCount).toBe(1);
});

test("explicit Stop wakes a pending read and rejects media after closure", async () => {
  const { socket, adapter } = fixture();
  const opening = adapter.open({ modelId: "gemini-4-live" });
  socket.open(); socket.server({ setupComplete: {} });
  const session = await opening;
  const pending = session.events()[Symbol.asyncIterator]().next();
  await session.close();
  await expect(pending).resolves.toMatchObject({ done: true });
  await expect(session.send({ type: "audio", pcm16le: new Uint8Array([1, 2]) })).rejects.toThrow("not connected");
  await session.close();
  expect(socket.closeCount).toBe(1);
  expect(socket.sent).toHaveLength(1);
});

const tool = { name: "fixture_tool", parameters: { type: "object" }, execution: "concurrent" } as const;

test("binds tool results by announced name and pending ID, with scheduling", async () => {
  const { adapter, socket } = fixture();
  const pending = adapter.open({ modelId: "gemini-4-live", tools: [tool] });
  socket.open();
  expect(socket.sent[0]).toMatchObject({ setup: { tools: [{ functionDeclarations: [{ name: tool.name, parametersJsonSchema: tool.parameters, behavior: "NON_BLOCKING" }] }] } });
  socket.server({ setupComplete: {} });
  const session = await pending;
  expect(session.capabilities.tools).toBe(true);
  const event = session.events()[Symbol.asyncIterator]();
  socket.server({ toolCall: { functionCalls: [{ id: "call-1", name: tool.name, args: { some: 1 } }] } });
  expect((await event.next()).value).toEqual({ type: "tool-call", calls: [{ id: "call-1", name: tool.name, args: { some: 1 } }] });
  const result = { id: "call-1", name: tool.name, response: { result: "ok" }, delivery: "when-idle" } as const;
  await expect(session.sendToolResponses!([{ ...result, name: "wrong" }])).rejects.toThrow("Invalid");
  await session.sendToolResponses!([result]);
  expect(socket.sent.at(-1)).toEqual({ toolResponse: { functionResponses: [{
    id: result.id, name: result.name, response: result.response, scheduling: "WHEN_IDLE",
  }] } });
  await expect(session.sendToolResponses!([result])).rejects.toThrow("Invalid");
  await session.close();
});

test("drops cancelled queued calls and rejects late results", async () => {
  const { adapter, socket } = fixture();
  const pending = adapter.open({ modelId: "gemini-4-live", tools: [tool] });
  socket.open(); socket.server({ setupComplete: {} });
  const session = await pending;
  const event = session.events()[Symbol.asyncIterator]();
  socket.server({ toolCall: { functionCalls: [{ id: "c1", name: tool.name }] } });
  socket.server({ toolCallCancellation: { ids: ["c1"] } });
  expect((await event.next()).value).toEqual({ type: "tool-cancel", ids: ["c1"] });
  await expect(session.sendToolResponses!([{ id: "c1", name: tool.name, response: {} }])).rejects.toThrow("Invalid");
  socket.server({ goAway: { timeLeft: "5s" } });
  expect((await event.next()).value).toEqual({ type: "go-away" });
  await session.close();
});

test("rejects invalid declarations and does not dispatch unannounced calls", async () => {
  const { adapter, socket } = fixture();
  await expect(adapter.open({ modelId: "gemini-4-live", tools: [tool, tool] })).rejects.toThrow("declarations");
  const pending = adapter.open({ modelId: "gemini-4-live", tools: [tool] });
  socket.open(); socket.server({ setupComplete: {} });
  const session = await pending;
  socket.server({ toolCall: { functionCalls: [{ id: "c1", name: "not_announced" }] } });
  await expect(session.events()[Symbol.asyncIterator]().next()).rejects.toThrow("invalid or rejected");
  expect(socket.closeCount).toBe(1);
});

test("rejects concurrent tools on other models before opening a socket", async () => {
  const { adapter, socket } = fixture();
  await expect(adapter.open({ modelId: "gemini-3.1-flash-live-preview", tools: [tool] })).rejects.toThrow("Concurrent tools");
  expect(socket.sent).toHaveLength(0);
});

test("reports blocking tools and explicitly configures blocking on Gemini 4", async () => {
  const { adapter, socket } = fixture();
  const pending = adapter.open({ modelId: "gemini-4-live", tools: [{ name: tool.name, parameters: tool.parameters }] });
  socket.open(); socket.server({ setupComplete: {} });
  const session = await pending;
  expect(session.capabilities.toolExecution).toBe("blocking");
  expect(socket.sent[0]).toMatchObject({ setup: { tools: [{ functionDeclarations: [{ behavior: "BLOCKING" }] }] } });
  socket.server({ toolCall: { functionCalls: [{ id: "c1", name: tool.name }] } });
  await expect(session.sendToolResponses!([{ id: "c1", name: tool.name, response: {}, delivery: "silent" }])).rejects.toThrow("Invalid");
  await session.close();
});

test("forwards sparse Gemini usage observations without invented scope or identity", async () => {
  const { socket, adapter } = fixture();
  const pending = adapter.open({ modelId: "gemini-live" });
  socket.open(); socket.server({ setupComplete: {} });
  const session = await pending;
  const events = session.events()[Symbol.asyncIterator]();
  const payload = { usageMetadata: {
    promptTokenCount: 15, cachedContentTokenCount: 0, thoughtsTokenCount: -1,
    promptTokensDetails: [{ modality: "AUDIO", tokenCount: 8 }],
  } };
  socket.server({ usageMetadata: { totalTokenCount: null } });
  socket.server(payload);
  socket.server(payload);
  const usage = { type: "usage", usage: { scope: "unspecified", counts: { inputTokens: 15, cachedInputTokens: 0 },
    breakdown: { input: [{ modality: "AUDIO", tokens: 8 }] } } };
  expect((await events.next()).value).toEqual(usage);
  expect((await events.next()).value).toEqual(usage);
  await session.close();
});
