"use strict";

const MAX_FRAME_BYTES = 256 * 1024;
const MAX_AUDIO_BYTES = 4096;
const MAX_TEXT_LENGTH = 1000;

function validateMedia(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const fields = Object.keys(input);
  if (input.type === "text" && fields.length === 2 && typeof input.text === "string") {
    const text = input.text.trim();
    return text.length > 0 && text.length <= MAX_TEXT_LENGTH ? { type: "text", text } : null;
  }
  if (input.type === "audio" && fields.length === 2 && input.pcm16le instanceof Uint8Array) {
    const bytes = input.pcm16le;
    return bytes.length >= 2 && bytes.length <= MAX_AUDIO_BYTES && bytes.length % 2 === 0
      ? { type: "audio", pcm16le: bytes }
      : null;
  }
  if (input.type === "frame" && fields.length === 2 && input.bytes instanceof Uint8Array) {
    const bytes = input.bytes;
    return bytes.length >= 4 &&
      bytes.length <= MAX_FRAME_BYTES &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[bytes.length - 2] === 0xff &&
      bytes[bytes.length - 1] === 0xd9
      ? { type: "frame", bytes, mimeType: "image/jpeg" }
      : null;
  }
  return null;
}

function permitMedia(input, counts, now) {
  const last = counts.get(input.type);
  const interval = { frame: 1000, audio: 25, text: 400 }[input.type];
  if (last !== undefined && now - last < interval) return false;
  counts.set(input.type, now);
  return true;
}

function createFixture() {
  let resolver;
  let closed = false;
  let greeted = false;
  const queue = [];
  function publish(next) {
    if (closed) return;
    if (resolver) {
      const current = resolver;
      resolver = undefined;
      current(next);
    } else queue.push(next);
  }
  return {
    capabilities: { audioInputHz: 16_000, audioOutputHz: 24_000, maxFrameRate: 1, textInput: true },
    async send(input) {
      if (closed) throw Error("Fixture closed");
      if (input.type === "text" || !greeted) {
        greeted = true;
        publish({
          value: { type: "text", source: "model", text: "本地测试已收到输入。没有向模型或网络发送数据。" },
        });
      }
    },
    events() {
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          if (closed) return { done: true };
          if (queue.length) return queue.shift();
          return new Promise((resolve) => {
            resolver = resolve;
          });
        },
      };
    },
    async close() {
      publish({ done: true });
      closed = true;
      queue.length = 0;
    },
  };
}

module.exports = { createFixture, permitMedia, validateMedia };
