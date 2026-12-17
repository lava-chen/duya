import { expect, test } from "vitest";
import { createOpenAIRealtimeAdapter } from "../../providers/openai/realtime.js";

class Socket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  sent: any[] = [];
  closed = 0;
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.closed++; this.readyState = 3; }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  server(value: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
}

function fixture() {
  const socket = new Socket();
  const adapter = createOpenAIRealtimeAdapter({ apiKey: "fixture-secret", connect: (url, headers) => {
    expect(url).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1");
    expect(headers).toEqual({ Authorization: "Bearer fixture-secret" });
    return socket as unknown as WebSocket;
  } });
  return { adapter, socket };
}
const modelId = "gpt-realtime-2.1";

test("waits for GA session update, then sends PCM, explicit image, and text", async () => {
  const { adapter, socket } = fixture();
  let ready = false;
  const pending = adapter.open({ modelId }).then(value => { ready = true; return value; });
  socket.open();
  socket.server({ type: "session.created" });
  await Promise.resolve();
  expect(ready).toBe(false);
  expect(socket.sent[0]).toMatchObject({ type: "session.update", session: {
    type: "realtime", output_modalities: ["audio"], tools: [],
    audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: { interrupt_response: false } } },
  } });
  socket.server({ type: "session.updated" });
  const live = await pending;
  expect(live.capabilities).toMatchObject({ audioInputHz: 24000, audioOutputHz: 24000, manualInterruption: false, serverInterruption: false });
  await live.send({ type: "audio", pcm16le: Uint8Array.of(1,2) });
  await live.send({ type: "frame", mimeType: "image/png", bytes: Uint8Array.of(1,2) });
  await live.send({ type: "text", text: "Describe this." });
  expect(socket.sent.slice(1).map(item => item.type)).toEqual([
    "input_audio_buffer.append", "conversation.item.create", "conversation.item.create", "response.create",
  ]);
  expect(socket.sent[2].item.content[0]).toEqual({ type: "input_image", image_url: "data:image/png;base64,AQI=" });
  const events = live.events()[Symbol.asyncIterator]();
  socket.server({ type: "response.output_audio.delta", delta: "AQI=" });
  expect((await events.next()).value).toEqual({ type: "audio", sampleRate: 24000, pcm16le: Buffer.from([1,2]) });
  socket.server({ type: "response.done", response: { status: "completed" } });
  expect((await events.next()).value).toEqual({ type: "turn-end" });
  await live.close();
  expect((await events.next()).done).toBe(true);
  expect(socket.closed).toBe(1);
});

test("redacts provider errors and closes before setup", async () => {
  const { adapter, socket } = fixture();
  const pending = adapter.open({ modelId });
  socket.open();
  socket.server({ type: "error", error: { message: "fixture-secret" } });
  await expect(pending).rejects.toThrow(/^OpenAI Realtime returned an invalid or rejected message$/);
  expect(socket.closed).toBe(1);
});
test("abort discards unplayed audio without pretending to truncate provider state", async () => {
  const { adapter, socket } = fixture();
  const abort = new AbortController();
  const pending = adapter.open({ modelId, signal: abort.signal });
  socket.open();
  socket.server({ type: "session.updated" });
  const live = await pending;
  socket.server({ type: "response.output_audio.delta", delta: "AQI=" });
  abort.abort();
  await expect(live.events()[Symbol.asyncIterator]().next()).rejects.toThrow("cancelled");
  expect(socket.sent.map(item => item.type)).toEqual(["session.update"]);
  expect(socket.closed).toBe(1);
});

test("rejects a text turn while a response is active without writing a duplicate user item", async () => {
  const { adapter, socket } = fixture();
  const opening = adapter.open({ modelId });
  socket.open();
  socket.server({ type: "session.updated" });
  const live = await opening;
  await live.send({ type: "text", text: "first" });
  await expect(live.send({ type: "text", text: "not yet" })).rejects.toThrow("already responding");
  expect(socket.sent.map(item => item.type)).toEqual(["session.update", "conversation.item.create", "response.create"]);
  socket.server({ type: "response.done", response: { status: "completed" } });
  await expect(live.send({ type: "text", text: "next" })).resolves.toBeUndefined();
  await live.close();
});

test("rejects a tool-enabled session before connecting instead of silently downgrading it", async () => {
  const { adapter, socket } = fixture();
  await expect(adapter.open({ modelId, tools: [{ name: "observe", parameters: { type: "object" } }] }))
    .rejects.toThrow("tools are not enabled");
  expect(socket.readyState).toBe(0);
  expect(socket.sent).toHaveLength(0);
});

test("preserves explicit response usage from canceled turns and emits it before failure", async () => {
  const { adapter, socket } = fixture();
  const pending = adapter.open({ modelId });
  socket.open(); socket.server({ type: "session.updated" });
  const live = await pending;
  const events = live.events()[Symbol.asyncIterator]();
  socket.server({ type: "response.output_audio.delta", delta: "AQI=" });
  socket.server({ type: "response.done", response: { id: "resp_cancel", status: "cancelled", usage: {
    input_tokens: 18, input_token_details: { cached_tokens: 0 },
  } } });
  expect((await events.next()).value).toEqual({ type: "usage", usage: {
    scope: "response", responseId: "resp_cancel", status: "cancelled", counts: { inputTokens: 18, cachedInputTokens: 0 },
  } });
  await expect(events.next()).rejects.toThrow("did not complete");
  expect(socket.closed).toBe(1);
});

test("ignores repeated OpenAI response IDs and omits missing counters", async () => {
  const { adapter, socket } = fixture();
  const pending = adapter.open({ modelId });
  socket.open(); socket.server({ type: "session.updated" });
  const live = await pending;
  const events = live.events()[Symbol.asyncIterator]();
  const done = { type: "response.done", response: { id: "resp_1", status: "completed", usage: {
    output_token_details: { audio_tokens: 2 }, output_tokens: 5, total_tokens: null,
  } } };
  socket.server(done);
  socket.server(done);
  socket.server({ type: "response.done", response: { id: "resp_2", status: "completed" } });
  expect((await events.next()).value).toEqual({ type: "usage", usage: {
    scope: "response", responseId: "resp_1", status: "completed", counts: { outputTokens: 5 },
    breakdown: { output: [{ modality: "audio", tokens: 2 }] },
  } });
  expect((await events.next()).value).toEqual({ type: "turn-end" });
  expect((await events.next()).value).toEqual({ type: "turn-end" });
  await live.close();
  expect((await events.next()).done).toBe(true);
});
