import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type { AppEventPage } from "@duya-ai/client-sdk/app";
import type { JsonValue } from "@duya-ai/protocol";
import type { VerifiedInstalledAppLauncher, VerifiedInstalledAppSource } from "@duya/client/host";

const LIMIT = 8192;
const KEY = /^[a-zA-Z0-9_.:-]{1,128}$/;
type Result = { actorId: string; page?: AppEventPage };
type Pending = { id: string; op: string; resolve(result: Result): void; reject(error: Error): void; timer: NodeJS.Timeout };

export function linuxOwnedAppControl(stream: Duplex) {
  let epoch: string | undefined;
  let pending: Pending | undefined;
  let bytes = Buffer.alloc(0);
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    epoch = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Private App control closed."));
      pending = undefined;
    }
    stream.destroy();
  }
  function onLine(line: Buffer) {
    const obj = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
    if (!obj || obj.v !== 1 || Array.isArray(obj)) throw new Error("Unsupported App control reply.");
    if (!epoch) {
      if (Object.keys(obj).length !== 2 || typeof obj.epoch !== "string" || !KEY.test(obj.epoch)) {
        throw new Error("Invalid App control generation.");
      }
      epoch = obj.epoch;
      return;
    }
    const accept = pending;
    if (!accept || obj.id !== accept.id || typeof obj.ok !== "boolean" ||
        Object.keys(obj).length !== (obj.ok ? accept.op === "poll" ? 6 : 4 : 3) ||
        (obj.ok && (typeof obj.actorId !== "string" || !KEY.test(obj.actorId)))) {
      throw new Error("Unexpected App control response.");
    }
    let page: AppEventPage | undefined;
    if (obj.ok && accept.op === "poll") {
      if (!Number.isSafeInteger(obj.next) || obj.next < 0 || !Array.isArray(obj.events) || obj.events.length > 16 ||
          !obj.events.every((event: unknown) => event !== null && typeof event === "object" &&
            Object.keys(event).length === 2 && "name" in event && typeof event.name === "string" &&
            KEY.test(event.name) && "data" in event)) throw new Error("Invalid App event page.");
      page = { next: obj.next, events: obj.events };
    }
    pending = undefined;
    clearTimeout(accept.timer);
    if (!obj.ok) accept.reject(new Error("Kernel refused the App operation."));
    else accept.resolve({ actorId: obj.actorId, ...(page ? { page } : {}) });
  }
  stream.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      const lineEnd = chunk.indexOf(10);
      if (bytes.length + chunk.length > LIMIT || (lineEnd !== -1 && lineEnd !== chunk.length - 1)) {
        throw new Error("Oversized or unsolicited App control frame.");
      }
      bytes = Buffer.concat([bytes, chunk]);
      if (lineEnd === -1) return;
      const assembled = bytes;
      bytes = Buffer.alloc(0);
      onLine(assembled.subarray(0, -1));
    } catch { close(); }
  });
  stream.on("error", close);
  stream.on("end", close);
  stream.on("close", close);

  function request({ op, ...data }: { op: string; [key: string]: JsonValue }): Promise<Result> {
    if (closed || !epoch || pending) return Promise.reject(new Error("Private App control unavailable."));
    const id = randomUUID();
    const wire = JSON.stringify({ v: 1, id, epoch, op, ...data }) + "\n";
    if (Buffer.byteLength(wire) > LIMIT) return Promise.reject(new Error("App control request exceeds its bound."));
    return new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(close, 5000);
      timer.unref();
      pending = { id, op, resolve, reject, timer };
      stream.write(wire, error => { if (error) close(); });
    });
  }
  return { request, close, getEpoch: () => epoch };
}

export function ownedLinuxAppLauncher(
  getOwnedChannel: () => ReturnType<typeof linuxOwnedAppControl> | undefined,
): VerifiedInstalledAppLauncher {
  const current = (source: VerifiedInstalledAppSource) => {
    const channel = getOwnedChannel();
    if (!channel || channel.getEpoch() !== source.scope.kernelEpoch ||
        source.approval.scope.kernelEpoch !== source.scope.kernelEpoch ||
        source.approval.scope.dataDir !== source.scope.dataDir ||
        source.approval.scope.socketPath !== source.scope.socketPath ||
        source.approval.profile !== "local-zero-authority/v1" ||
        source.approval.harnessEntrySha256 !== source.harnessEntrySha256) return undefined;
    return channel;
  };
  async function revoke(actorId: string, source: VerifiedInstalledAppSource) {
    const channel = current(source);
    if (!channel || (await channel.request({ op: "revoke", actorId })).actorId !== actorId) {
      throw new Error("Kernel App revocation not acknowledged.");
    }
  }
  return {
    async canLaunch(source) { return Boolean(current(source)); },
    async createPinnedActor(source) {
      const channel = current(source);
      if (!channel) throw new Error("Own Linux Kernel App generation not verified.");
      const { actorId } = await channel.request({
        op: "admit",
        generation: source.approval.generation,
        ...source.approval.binding,
        entrySha256: source.approval.harnessEntrySha256,
        entry: source.harnessEntry,
      });
      return actorId;
    },
    async authorizeActor(actorId, source) {
      const channel = current(source);
      if (!channel) return false;
      try { return (await channel.request({ op: "authorize", actorId })).actorId === actorId; }
      catch { return false; }
    },
    disposeUndelivered: revoke,
    revokeOwnedActor: revoke,
  };
}
