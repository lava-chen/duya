import { AIError } from "../core/errors.js";

/** Decode AWS EventStream frames, checking both CRCs before exposing payloads. */
export async function* readAwsEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<{ type: string; payload: unknown; messageType: string }> {
  const reader = stream.getReader();
  let pending = new Uint8Array(0);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const next = new Uint8Array(pending.length + value.length);
      next.set(pending); next.set(value, pending.length); pending = next;
      while (pending.length >= 12) {
        const view = new DataView(pending.buffer, pending.byteOffset, pending.byteLength);
        const length = view.getUint32(0);
        const headersLength = view.getUint32(4);
        if (length < 16 || length > 24 * 1024 * 1024 || headersLength > length - 16 || crc32(pending.subarray(0, 8)) !== view.getUint32(8)) {
          throw new AIError("protocol_error", "Invalid AWS event stream header");
        }
        if (pending.length < length) break;
        const frame = pending.subarray(0, length);
        if (crc32(frame.subarray(0, length - 4)) !== view.getUint32(length - 4)) throw new AIError("protocol_error", "Invalid AWS event stream checksum");
        const headers: Record<string, string> = {};
        let offset = 12;
        const end = 12 + headersLength;
        while (offset < end) {
          const nameLength = frame[offset++];
          if (offset + nameLength + 1 > end) throw new AIError("protocol_error", "Invalid AWS event stream headers");
          const name = decoder.decode(frame.subarray(offset, offset + nameLength)); offset += nameLength;
          const type = frame[offset++];
          let size: number;
          if (type === 6 || type === 7) {
            if (offset + 2 > end) throw new AIError("protocol_error", "Invalid AWS event stream header length");
            size = (frame[offset++] << 8) | frame[offset++];
          } else {
            const sizes: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 };
            if (!(type in sizes)) throw new AIError("protocol_error", "Unsupported AWS event stream header type");
            size = sizes[type];
          }
          if (offset + size > end) throw new AIError("protocol_error", "Invalid AWS event stream header value");
          if (type === 7) headers[name] = decoder.decode(frame.subarray(offset, offset + size));
          offset += size;
        }
        let payload: unknown;
        try { payload = JSON.parse(decoder.decode(frame.subarray(end, length - 4))); }
        catch { throw new AIError("protocol_error", "Invalid AWS event stream payload"); }
        yield { type: headers[":event-type"] ?? headers[":exception-type"] ?? "", messageType: headers[":message-type"] ?? "", payload };
        pending = pending.slice(length);
      }
    }
    if (pending.length) throw new AIError("protocol_error", "Truncated AWS event stream", true);
  } finally { reader.releaseLock(); }
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
