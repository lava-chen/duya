import React, { useEffect, useRef } from "react";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { SessionCodec } from "@duya/plugin/session";
import type { GrantSpec } from "@duya-ai/protocol";
import type { SandboxView } from "../configuration";
import { sandboxedViewProps } from "../views";
import { bindPermissionedKernelBridge, type SandboxScope } from "./permissioned-kernel-bridge";

export interface SandboxSessionAdapter {
  codec: SessionCodec;
  sessionTemplate?: string;
  grants?: readonly GrantSpec[];
  scopes: readonly SandboxScope[];
  workspace?: string;
}

export function SandboxPluginFrame({ view, kernel, endpoint, adapter }: {
  view: SandboxView; kernel: KernelClient; endpoint: string; adapter?: SandboxSessionAdapter;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!frame.current || !adapter) return;
    const iframe = frame.current;
    const registration = adapter;
    const nonce = crypto.randomUUID();
    const scopes = (view.scopes ?? []).filter(scope => adapter.scopes.includes(scope));
    const bootstrap = `<script>(() => {
      const binding = new MessageChannel();
      Object.defineProperty(window, "duyaSessionPort", {value: binding.port1});
      parent.postMessage({type: "duya.session.connect", nonce: ${JSON.stringify(nonce)}}, "*", [binding.port2]);
    })()</script>`;
    let disconnect: (() => void) | undefined;
    function connect(event: MessageEvent) {
      if (disconnect || event.source !== iframe.contentWindow || event.origin !== "null" ||
          event.data?.type !== "duya.session.connect" || event.data.nonce !== nonce || event.ports.length !== 1) return;
      disconnect = bindPermissionedKernelBridge(event.ports[0], {
        kernel, endpoint, pluginId: view.id,
        codec: registration.codec, sessionTemplate: registration.sessionTemplate, grants: registration.grants,
        permissions: { scopes, workspace: registration.workspace }, storage: localStorage,
      });
    }
    // The isolated document transfers the port, so navigation cannot receive a fresh privileged port.
    window.addEventListener("message", connect);
    iframe.srcdoc = sandboxedViewProps(view.title, bootstrap + view.html).srcDoc;
    return () => {
      window.removeEventListener("message", connect);
      disconnect?.();
    };
  }, [view, kernel, endpoint, adapter]);

  const props = sandboxedViewProps(view.title, view.html);
  return <iframe ref={frame} {...props} srcDoc={adapter ? undefined : props.srcDoc} />;
}
