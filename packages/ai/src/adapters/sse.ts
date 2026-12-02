export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Parses an HTTP `text/event-stream` ReadableStream into discrete SSE events,
 * supporting both `\n\n` and `\r\n\r\n` boundaries.
 */
export async function* readSseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";

  const parseBlock = (rawBlock: string): SseEvent | null => {
    let event = "message";
    const dataLines: string[] = [];
    for (const line of rawBlock.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return null;
    return { event, data: dataLines.join("\n") };
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buf)) !== null) {
        const rawBlock = buf.slice(0, boundary.index);
        buf = buf.slice(boundary.index + boundary[0].length);
        const ev = parseBlock(rawBlock);
        if (ev) yield ev;
      }
    }
    buf += decoder.decode().replace(/\r\n/g, "\n");
    if (buf.trim()) {
      const ev = parseBlock(buf);
      if (ev) yield ev;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
