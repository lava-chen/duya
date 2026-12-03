import React, { useEffect, useMemo, useRef, useState } from "react";
import type { JsonValue } from "@duya/protocol";
import type { UiExtension, UiThemeMode, UiWorkbenchContext } from "../extensions/types";

export interface SandboxIframeContextPayload {
  readonly theme: UiThemeMode;
  readonly cssVars: Readonly<Record<string, string>>;
  readonly actorId: string | null;
  readonly protocol: string | null;
  readonly traits: ReadonlyArray<string>;
}

export interface SandboxIframeHostProps {
  readonly pluginId: string;
  readonly html: string;
  readonly context: SandboxIframeContextPayload;
  readonly title?: string;
  readonly minHeight?: number;
  readonly onOpenPanel?: (pageId: string, title?: string) => void;
  readonly onRespondInteraction?: (
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ) => void;
}

const HOST_BRIDGE_PREAMBLE = `<script>
(function() {
  var listeners = [];
  window.duyaHost = {
    post: function(type, payload) {
      window.parent.postMessage({ source: "duya-sandbox", type: type, payload: payload }, "*");
    },
    onContext: function(fn) {
      if (typeof fn === "function") listeners.push(fn);
    }
  };
  window.addEventListener("message", function(event) {
    var msg = event && event.data;
    if (!msg || msg.type !== "duya:context") return;
    if (msg.payload && msg.payload.cssVars) {
      var vars = msg.payload.cssVars;
      for (var k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k) && typeof vars[k] === "string") {
          document.documentElement.style.setProperty(k, vars[k]);
        }
      }
    }
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](msg.payload); } catch (e) {}
    }
  });
})();
</script>`;

function buildSandboxedDocument(html: string): string {
  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;";
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  body { margin: 0; font-family: sans-serif; color: var(--text, #e5e7eb); background: transparent; }
</style>
${HOST_BRIDGE_PREAMBLE}
</head>
<body>${html}</body>
</html>`;
}

/**
 * Tier-3 sandboxed iframe container for untrusted third-party UI plugins.
 *
 * Uses `sandbox="allow-scripts"` WITHOUT `allow-same-origin`, enforcing an
 * opaque origin and whitelisted `postMessage` bridge gated by `event.source`.
 */
export function SandboxIframeHost({
  pluginId,
  html,
  context,
  title,
  minHeight = 220,
  onOpenPanel,
  onRespondInteraction,
}: SandboxIframeHostProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(minHeight);
  const srcDoc = useMemo(() => buildSandboxedDocument(html), [html]);

  const pushContext = () => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type: "duya:context", payload: context }, "*");
  };

  useEffect(() => {
    pushContext();
  });

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || event.source !== iframeWin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.source !== "duya-sandbox" || typeof data.type !== "string") {
        return;
      }
      const payload = (data.payload ?? null) as Record<string, unknown> | null;
      if (data.type === "resize" && payload && typeof payload.height === "number") {
        if (Number.isFinite(payload.height) && payload.height >= 60 && payload.height <= 2400) {
          setHeight(Math.round(payload.height));
        }
      } else if (data.type === "open_panel" && payload && typeof payload.pageId === "string") {
        onOpenPanel?.(
          payload.pageId,
          typeof payload.title === "string" ? payload.title : undefined,
        );
      } else if (
        data.type === "respond_interaction" &&
        payload &&
        typeof payload.id === "string"
      ) {
        onRespondInteraction?.(
          payload.id,
          (payload.value ?? null) as JsonValue,
          payload.cancelled === true,
        );
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onOpenPanel, onRespondInteraction]);

  return (
    <iframe
      ref={iframeRef}
      title={title ?? pluginId}
      data-duya-sandbox-plugin={pluginId}
      sandbox="allow-scripts"
      srcDoc={srcDoc}
      onLoad={pushContext}
      style={{ width: "100%", height: `${height}px`, border: 0 }}
      className="rounded-lg bg-transparent"
    />
  );
}

export interface CreateSandboxPanelExtensionOptions {
  readonly pluginId: string;
  readonly pageId?: string;
  readonly title?: string;
  readonly html: string;
  readonly cssVars?: Readonly<Record<string, string>>;
  readonly onRespondInteraction?: (
    id: string,
    value: JsonValue,
    cancelled?: boolean,
  ) => void;
}

/**
 * Adapts a `sandbox-iframe` plugin HTML bundle into a `UiExtension` that registers
 * a workbench panel page and an opening command.
 */
export function createSandboxPanelExtension(
  options: CreateSandboxPanelExtensionOptions,
): UiExtension {
  const pageId = options.pageId ?? `plugin:${options.pluginId}`;
  const title = options.title ?? options.pluginId;
  return {
    name: `sandbox:${options.pluginId}`,
    order: 60,
    register(api) {
      api.registerPanelPage?.({
        id: pageId,
        title,
        render: (_tab, ctx: UiWorkbenchContext) => (
          <SandboxIframeHost
            pluginId={options.pluginId}
            title={title}
            html={options.html}
            context={{
              theme: ctx.theme,
              cssVars: options.cssVars ?? {},
              actorId: ctx.activeActorId,
              protocol: ctx.activeProjection?.protocol ?? null,
              traits: ctx.activeProjection?.traits ?? [],
            }}
            onOpenPanel={(targetPageId, targetTitle) => {
              ctx.openPanel(targetPageId, targetTitle);
            }}
            onRespondInteraction={options.onRespondInteraction}
          />
        ),
      });

      api.registerCommand?.({
        id: `open-${options.pluginId}`,
        description: `Open ${title}`,
        run(ctx) {
          ctx.openPanel(pageId, title);
        },
      });
    },
  };
}
