import { DexterPredictionEpisode } from "./session.js";
import type { ActionObservation, ActionPrediction } from "../../inference/action/index.js";
import type { ProviderRoute } from "../../inference/governance.js";
import { decodeDexterReply, DEXTER_PROTOCOL_VERSION, type DexterRect, type DexterRow } from "./protocol.js";

export type { DexterRect } from "./protocol.js";

const MAX_IMAGE = 512 * 1024;
const MAX_WIRE = 4 * 1024 * 1024;
const MAX_BUFFERED = MAX_WIRE;
const MAX_STEPS = 128;
export const dexterActionCatalog = {
  providerId: "dexter", modelId: "dexter-local", displayName: "Dexter (local)", source: "builtin",
  interfaces: [{
    kind: "action", id: "duya.action@1", protocol: `dexter-msgpack-v${DEXTER_PROTOCOL_VERSION}`,
    observation: ["jpeg", "pointer-state"], output: "pointer-action-chunk", maxSteps: MAX_STEPS,
    episodeReset: true, predictionOnly: true,
  }],
} as const;
const MAX_COORDINATE = 1_000_000;
const PREDICT_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 120_000;

export interface LocalDexterOptions {
  /** Explicit, canonical trusted Host URL, not user input or model output. */
  readonly endpoint: string;
  readonly key: string;
  readonly display: DexterRect;
  readonly wanted: DexterRect;
  /** Host-supplied JPEG for the negotiated capture; may be synthetic. Never performs capture itself. */
  readonly warmup: (capture: DexterRect) => Uint8Array;
}

interface LocalDexterOpen {
  readonly route: ProviderRoute;
  readonly episodeId: string;
  readonly instructions: string;
  readonly signal: AbortSignal;
}

interface LocalDexterEpisode {
  predict(observation: ActionObservation, signal: AbortSignal): Promise<ActionPrediction>;
  close(): void;
}

function reviewedEndpoint(endpoint: string): string {
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new Error("Invalid Dexter endpoint"); }
  if (url.href !== endpoint || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}\/ws$/u.test(endpoint)) {
    throw new Error("Dexter endpoint must be a pinned numeric-loopback HTTP /ws URL with explicit port");
  }
  url.protocol = "ws:";
  return url.href;
}

function checkedRect(value: DexterRect): Readonly<DexterRect> {
  if (!value || !Number.isSafeInteger(value.x) || !Number.isSafeInteger(value.y)
      || Math.abs(value.x) > 8192 || Math.abs(value.y) > 8192
      || !Number.isSafeInteger(value.w) || !Number.isSafeInteger(value.h)
      || value.w < 1 || value.h < 1 || value.w > 8192 || value.h > 8192) {
    throw new Error("Invalid Dexter capture rectangle");
  }
  return Object.freeze({ x: value.x, y: value.y, w: value.w, h: value.h });
}

function imageBytes(bytes: unknown): bytes is Uint8Array {
  return bytes instanceof Uint8Array && bytes.length >= 4 && bytes.length <= MAX_IMAGE
    && bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217;
}

function stateRow(value: unknown): value is DexterRow {
  return Array.isArray(value) && value.length === 5
    && Array.from(value).every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= MAX_COORDINATE);
}

type Pending = {
  readonly frameId: number;
  readonly resolve: (value: ActionPrediction) => void;
  readonly reject: (error: Error) => void;
  cleanup(): void;
};

/** Trusted, local-only prediction transport. Does not launch a process, grant authority or perform actions. */
export function createLocalDexterActionProvider(options: LocalDexterOptions):
  (input: LocalDexterOpen) => Promise<LocalDexterEpisode> {
  const endpoint = options.endpoint;
  const address = reviewedEndpoint(endpoint);
  const key = options.key;
  if (typeof key !== "string" || !/^[!-~]{1,512}$/u.test(key)) throw new Error("Invalid Dexter endpoint credential");
  const display = checkedRect(options.display);
  const wanted = checkedRect(options.wanted);
  const warmup = options.warmup;
  if (typeof warmup !== "function") throw new Error("Dexter requires a warmup frame source");

  return async ({ route, episodeId, instructions, signal }) => {
    if (route.capabilityId !== "duya.action@1" || route.model.providerId !== "dexter" || route.endpoint !== endpoint) {
      throw new Error("Dexter route does not match the pinned Host endpoint");
    }
    if (signal.aborted) throw new Error("Dexter episode cancelled");
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(episodeId) || typeof instructions !== "string"
        || !instructions.trim() || Buffer.byteLength(instructions) > 4096) {
      throw new Error("Invalid Dexter episode");
    }
    let socket: WebSocket;
    try {
      // Node's Undici WebSocket uses an error-on-redirect handshake. Credentials
      // are scoped to this exact numeric loopback address, never in the URL.
      if (!process.versions?.node) throw new Error();
      const NodeWebSocket = WebSocket as unknown as new (
        url: string, init: { headers: Readonly<Record<string, string>> },
      ) => WebSocket;
      socket = new NodeWebSocket(address, { headers: { Authorization: `Bearer ${key}` } });
      socket.binaryType = "arraybuffer";
    } catch { throw new Error("Could not connect to Dexter"); }

    let done = false;
    let ready = false;
    let pending: Pending | undefined;
    let originMs: number | undefined;
    let lastMs = -Infinity;
    let openResolve!: (episode: LocalDexterEpisode) => void;
    let openReject!: (error: Error) => void;
    const opened = new Promise<LocalDexterEpisode>((resolve, reject) => { openResolve = resolve; openReject = reject; });
    const episode = new DexterPredictionEpisode(bytes => {
      if (done || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount + bytes.byteLength > MAX_BUFFERED) {
        throw new Error("Dexter write buffer unavailable");
      }
      socket.send(bytes);
    });
    const timer = setTimeout(() => finish("Dexter setup timed out"), CONNECT_TIMEOUT_MS);
    const cancel = () => finish("Dexter episode cancelled");
    const disconnected = () => finish("Dexter disconnected");
    function finish(reason: string) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      episode.close();
      signal.removeEventListener("abort", cancel);
      socket.removeEventListener("message", receive);
      socket.removeEventListener("open", configure);
      // Keep the close/error listeners inert so browser implementations never
      // surface raw provider diagnostics on cancellation.
      try { socket.close(); } catch { /* Local data was already discarded. */ }
      const error = new Error(reason);
      if (!ready) openReject(error);
      if (pending) {
        const stopped = pending;
        pending = undefined;
        stopped.cleanup();
        stopped.reject(error);
      }
    }
    function configure() {
      if (done) return;
      const platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
      try { episode.configure(platform); }
      catch { finish("Dexter configuration failed"); }
    }
    function receive(event: MessageEvent) {
      if (done) return;
      try {
        if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > MAX_WIRE) throw new Error();
        const bytes = new Uint8Array(event.data);
        const message = decodeDexterReply(bytes);
        const result = episode.receive(bytes);
        switch (message.type) {
          case "server_config":
            episode.setView(display, wanted, capture => {
              const frame = warmup(checkedRect(capture));
              if (!imageBytes(frame)) throw new Error();
              return frame;
            });
            break;
          case "warmup_done":
            episode.begin(episodeId, instructions);
            break;
          case "session_ready":
            if (message.session_id !== episodeId) throw new Error();
            clearTimeout(timer);
            ready = true;
            openResolve({ predict, close: () => finish("Dexter episode closed") });
            break;
          case "actions":
            if (pending && result && result.session_id === episodeId && result.read_frame_id === pending.frameId) {
              if (result.rows.length > MAX_STEPS || !result.rows.every(stateRow)
                  || result.first_frame_id - result.read_frame_id > MAX_STEPS) throw new Error();
              const expected = pending;
              pending = undefined;
              expected.cleanup();
              expected.resolve({
                episodeId, readFrameId: result.read_frame_id, firstFrameId: result.first_frame_id,
                steps: result.rows.map(row => [...row]),
              });
            }
            break;
        }
      } catch { finish("Dexter protocol rejected the response"); }
    }
    async function predict(observation: ActionObservation, requestSignal: AbortSignal): Promise<ActionPrediction> {
      if (done || !ready || pending || requestSignal.aborted || signal.aborted) throw new Error("Dexter episode is unavailable");
      const { frameId, capturedAtMs, image, state } = observation;
      if (!Number.isSafeInteger(frameId) || frameId < 1 || !Number.isFinite(capturedAtMs) || capturedAtMs < lastMs
          || !imageBytes(image) || !stateRow(state)) throw new Error("Invalid Dexter observation");
      return new Promise((resolve, reject) => {
        const cancelled = () => finish("Dexter prediction cancelled");
        const deadline = setTimeout(() => finish("Dexter prediction timed out"), PREDICT_TIMEOUT_MS);
        requestSignal.addEventListener("abort", cancelled, { once: true });
        pending = {
          frameId, resolve, reject,
          cleanup() { clearTimeout(deadline); requestSignal.removeEventListener("abort", cancelled); },
        };
        try {
          originMs ??= capturedAtMs;
          lastMs = capturedAtMs;
          episode.submit({ frameId, frame: image, state, timeSeconds: (capturedAtMs - originMs) / 1000, request: true });
        } catch { finish("Dexter rejected the observation"); }
      });
    }
    socket.addEventListener("open", configure, { once: true });
    socket.addEventListener("message", receive);
    socket.addEventListener("error", disconnected, { once: true });
    socket.addEventListener("close", disconnected, { once: true });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    return opened;
  };
}
