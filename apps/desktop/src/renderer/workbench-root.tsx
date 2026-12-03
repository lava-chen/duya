import React, { useEffect, useState } from "react";
import "@duya/ui/workbench.css";
import { parseClientActivationPayload } from "@duya/plugin";
import { UiSessionHub, UiWorkbenchLoader } from "@duya/ui/runtime";
import { createBuiltinUiExtensions } from "@duya/ui/extensions";
import { createDesktopWorkbenchFiles } from "./workbench-files";
import { createDesktopWorkbenchReview } from "./workbench-review";
import { createDesktopWorkbenchTerminal } from "./workbench-terminal";
import { connectDesktopWorkbenchKernel } from "./workbench-kernel";

async function loadDesktopActivationPayload() {
  const result = await window.electronAPI?.plugin?.getActivationPayload();
  if (!result?.success || !result.data) {
    throw new Error(result?.error ?? "Failed to load desktop activation payload");
  }
  return parseClientActivationPayload(result.data);
}

const workbenchOptions = {
  includeBuiltins: false,
  extraExtensions: createBuiltinUiExtensions({
    ...(window.electronAPI?.files ? { files: createDesktopWorkbenchFiles(window.electronAPI.files) } : {}),
    ...(window.electronAPI?.git ? { review: createDesktopWorkbenchReview(window.electronAPI.git) } : {}),
    ...(window.electronAPI?.terminal ? { terminal: createDesktopWorkbenchTerminal(window.electronAPI) } : {}),
  }),
};

export default function WorkbenchRoot({ onReady }: { onReady: () => void }) {
  const [hub, setHub] = useState<UiSessionHub | undefined>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let booting = true;
    let release: (() => void) | undefined;
    setHub(undefined); setError(false);
    void (async () => {
      const port = window.electronAPI?.workbenchKernel;
      if (!port) throw new Error("Kernel bridge unavailable");
      const connection = await connectDesktopWorkbenchKernel(port);
      const sessionHub = new UiSessionHub({ client: connection.client });
      let disposed = false;
      release = () => {
        if (disposed) return;
        disposed = true;
        connection.close();
        void sessionHub.dispose().catch(() => {});
      };
      if (cancelled) { release(); return; }
      const summaries = await sessionHub.refreshSummaries();
      if (cancelled) { release(); return; }
      if (summaries[0]) await sessionHub.openOrFocus(summaries[0].actorId);
      if (cancelled) { release(); return; }
      setHub(sessionHub);
    })().catch(() => { release?.(); if (!cancelled) setError(true); }).finally(() => {
      booting = false;
      if (cancelled) release?.();
    });
    return () => { cancelled = true; if (!booting) release?.(); };
  }, [attempt]);
  const chinese = navigator.language.toLowerCase().startsWith("zh");
  return <>
    {error && <div role="alert" className="p-2 text-xs text-[var(--error)]">{chinese ? "无法连接 Kernel" : "Kernel unavailable"} <button type="button" onClick={() => setAttempt((value) => value + 1)}>{chinese ? "重试" : "Retry"}</button></div>}
    <UiWorkbenchLoader loadPayload={loadDesktopActivationPayload} activateOptions={workbenchOptions} locale={navigator.language} onReady={onReady} hub={hub} />
  </>;
}
