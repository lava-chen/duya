import { connectWireTransport } from "@duya-ai/client-sdk/ws";
import type { WireFrame } from "@duya-ai/protocol";
import type { DuyaHostApi, NativeOwnerEndpoint } from "../shared/ipc-contract";

/** Browser-side adapter for the Main-owned native pipe. No socket or token
 * is interpreted by the renderer. Streaming/push support is deliberately
 * absent until the native protocol has that independent admission. */
export function connectOwnerIpcClient(
  kernel: DuyaHostApi["kernel"], endpoint: NativeOwnerEndpoint,
) {
  const exchange = kernel.ownerExchange;
  const closeOwner = kernel.ownerClose;
  if (!exchange || !closeOwner) throw new Error("Native owner IPC unavailable");
  let closed = false;
  let onFrame: ((frame: WireFrame) => void) | undefined;
  let onClose: (() => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    onClose?.();
    void closeOwner(endpoint.ownerSession).catch(() => {});
  };
  return connectWireTransport({
    async connect(frame, end) { onFrame = frame; onClose = end; },
    async send(frame) {
      if (closed || frame.frame !== "call") throw new Error("Invalid owner IPC call");
      try {
        const reply = await exchange(endpoint.ownerSession, frame);
        if (closed || reply.frame !== "reply" || reply.id !== frame.id) {
          throw new Error("Invalid or revoked owner IPC receipt");
        }
        onFrame?.(reply);
      } catch (error) { close(); throw error; }
    },
    close,
  });
}
