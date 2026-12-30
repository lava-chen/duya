import { connectWireTransport } from "@duya-ai/client-sdk/ws";
import type { WireFrame } from "@duya-ai/protocol";
import type { DuyaHostApi, NativeOwnerEndpoint } from "../shared/ipc-contract";

/** Browser-side adapter for the Main-owned native pipe. No socket or token
 * is interpreted by the renderer. Journal pushes remain generation-bound;
 * no provider reverse calls or alternate transport are admitted. */
export function connectOwnerIpcClient(
  kernel: DuyaHostApi["kernel"], endpoint: NativeOwnerEndpoint,
) {
  const exchange = kernel.ownerExchange;
  const closeOwner = kernel.ownerClose;
  if (!exchange || !closeOwner) throw new Error("Native owner IPC unavailable");
  let closed = false;
  let onFrame: ((frame: WireFrame) => void) | undefined;
  let onClose: (() => void) | undefined;
  let detach: (()=>void)|undefined;
  let pendingWatch=false;
  let subscription:string|undefined;
  let earlyCount=0;
  let earlySubscription:string|undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    detach?.();
    onClose?.();
    void closeOwner(endpoint.ownerSession).catch(() => {});
  };
  return connectWireTransport({
    async connect(frame, end) {
      onFrame = frame; onClose = end;
      detach=kernel.ownerPush?.(endpoint.ownerSession,push=>{
        if(closed)return;
        if(push.frame!=="push"||push.kind!=="journal_event"||
          (!pendingWatch&&push.subscription_id!==subscription)||
          (pendingWatch&&(++earlyCount>64||(earlySubscription&&push.subscription_id!==earlySubscription)))){close();return;}
        if(pendingWatch)earlySubscription=push.subscription_id;
        onFrame?.(push);
      });
    },
    async send(frame) {
      if (closed || frame.frame !== "call") throw new Error("Invalid owner IPC call");
      try {
        if(frame.op==="journal.watch"){
          if(pendingWatch||subscription)throw new Error("Native owner watch already exists");
          pendingWatch=true;earlyCount=0;earlySubscription=undefined;
        }
        const reply = await exchange(endpoint.ownerSession, frame);
        if (closed || reply.frame !== "reply" || reply.id !== frame.id) {
          throw new Error("Invalid or revoked owner IPC receipt");
        }
        if(frame.op==="journal.watch"){
          const result=reply.result as {subscription_id?:unknown}|null;
          if(reply.ok&&typeof result?.subscription_id!=="string")throw new Error("Invalid owner watch receipt");
          subscription=reply.ok?result!.subscription_id as string:undefined;
          if(earlySubscription&&earlySubscription!==subscription)throw new Error("Unbound native owner early push");
          pendingWatch=false;
        }
        if(frame.op==="journal.unwatch"&&reply.ok)subscription=undefined;
        onFrame?.(reply);
      } catch (error) { close(); throw error; }
    },
    close,
  });
}
