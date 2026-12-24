import React, { useEffect, useRef } from "react";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { SessionCodec } from "@duya/plugin/session";
import type { GrantSpec } from "@duya-ai/protocol";
import type { SandboxView } from "../configuration";
import { sandboxedViewProps } from "../views";
import { bindAppPort, verifyAppViewBinding } from "@duya-ai/client-sdk/app";
import { createAppSessionAdapter, type AppSessionPolicy } from "./app-session-adapter";
import type { InstalledAppPort } from "./installed-app-port";
import { bindPermissionedKernelBridge, type SandboxScope } from "./permissioned-kernel-bridge";

export interface SandboxSessionAdapter {
  codec: SessionCodec;
  sessionTemplate?: string;
  grants?: readonly GrantSpec[];
  scopes: readonly SandboxScope[];
  workspace?: string;
  app?: AppSessionPolicy;
}

export function SandboxPluginFrame({ view, kernel, endpoint, adapter, installedApps }: {
  view: SandboxView; kernel: KernelClient; endpoint: string; adapter?: SandboxSessionAdapter; installedApps?: InstalledAppPort;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!frame.current || (!adapter && !installedApps)) return;
    const iframe = frame.current;
    const registration = adapter;
    const nonce = crypto.randomUUID();
    const scopes = (view.scopes ?? []).filter(scope => registration?.scopes.includes(scope));
    const bootstrap = `<script>(() => {
      const binding = new MessageChannel();
      Object.defineProperty(window, "duyaSessionPort", {value: binding.port1});
      parent.postMessage({type: "duya.session.connect", nonce: ${JSON.stringify(nonce)}}, "*", [binding.port2]);
    })()</script>`;
    let disconnect: (() => void) | undefined;
    let closed = false;
    let verifiedView = !registration?.app && !installedApps;
    let handle: string | undefined;
    const app = registration?.app && { ...registration.app, binding: Object.freeze({ ...registration.app.binding }) };
    function connect(event: MessageEvent) {
      if (closed || !verifiedView || disconnect || event.source !== iframe.contentWindow || event.origin !== "null" ||
          event.data?.type !== "duya.session.connect" || event.data.nonce !== nonce || event.ports.length !== 1) return;
      if (installedApps) {
        if (!handle) return;
        const owner = handle;
        const port = event.ports[0];
        const close = bindAppPort(port, {
          create: () => installedApps.create(owner),
          disposeUndelivered: session => installedApps.disposeUndelivered(owner, session),
          send: (session, command, data) => installedApps.send(owner, session, command, data),
          poll: (session, after) => installedApps.poll(owner, session, after),
        });
        disconnect = () => { close(); port.close(); };
        return;
      }
      if (app) {
        if (!scopes.includes("session:own")) return;
        const port = event.ports[0];
        const close = bindAppPort(port, createAppSessionAdapter(kernel, app));
        disconnect = () => { close(); port.close(); };
        return;
      }
      if (!registration) return;
      disconnect = bindPermissionedKernelBridge(event.ports[0], {
        kernel, endpoint, pluginId: view.id,
        codec: registration.codec, sessionTemplate: registration.sessionTemplate, grants: registration.grants,
        permissions: { scopes, workspace: registration.workspace }, storage: localStorage,
      });
    }
    // The isolated document transfers the port, so navigation cannot receive a fresh privileged port.
    window.addEventListener("message", connect);
    if (installedApps && (view.scopes ?? []).includes("session:own")) {
      void (async () => {
        const opened = await installedApps.open(view.id);
        if (!opened) {
          if (!closed) iframe.srcdoc = sandboxedViewProps(view.title, view.html).srcDoc;
          return;
        }
        // Do not retain a handle that arrived after the frame navigated or unmounted.
        if (closed) { await installedApps.close(opened.handle); return; }
        handle = opened.handle;
        const observed = await installedApps.readBinding(handle);
        const verified = !closed && await verifyAppViewBinding(opened.binding, observed, view.id, view.html);
        if (!verified || closed) return;
        verifiedView = true;
        iframe.srcdoc = sandboxedViewProps(view.title, bootstrap + view.html).srcDoc;
      })().catch(() => {});
    } else if (!app) iframe.srcdoc = sandboxedViewProps(view.title, bootstrap + view.html).srcDoc;
    else if (scopes.includes("session:own")) {
      void app.readApprovedBinding()
        .then(observed => verifyAppViewBinding(app.binding, observed, view.id, view.html))
        .then(verified => {
          if (closed || !verified) return;
          verifiedView = true;
          iframe.srcdoc = sandboxedViewProps(view.title, bootstrap + view.html).srcDoc;
        }).catch(() => {});
    }
    return () => {
      closed = true;
      if (app || installedApps) iframe.removeAttribute("srcdoc");
      window.removeEventListener("message", connect);
      disconnect?.();
      if (installedApps && handle) void installedApps.close(handle).catch(() => {});
    };
  }, [view, kernel, endpoint, adapter, installedApps]);

  const props = sandboxedViewProps(view.title, view.html);
  return <iframe ref={frame} {...props} srcDoc={adapter || installedApps ? undefined : props.srcDoc} />;
}
