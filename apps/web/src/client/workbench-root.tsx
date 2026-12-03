import "@duya/ui/styles.css";
import React, { useEffect, useState } from 'react';
import { DuyaSessionClient, UiSessionHub } from '@duya/client';
import { connectWsClient } from '@duya/client-sdk/ws';
import { createCodingUiExtension } from '@duya/agent-coding/ui';
import { createBuiltinUiExtensions } from '@duya/ui/extensions';
import { fetchActivationPayload, UiWorkbenchLoader } from '@duya/ui/runtime';
import '@duya/ui/workbench.css';
import { WorkbenchSurface } from '@duya/ui/workspace';
import { createWebWorkbenchFiles } from './workbench-files.js';

const options = { includeBuiltins: false, extraExtensions: [...createBuiltinUiExtensions({ files: createWebWorkbenchFiles() }), createCodingUiExtension()] };
const loadPayload = () => fetchActivationPayload('/api/activation-plan');

export function WebWorkbenchRoot() {
  const [hub, setHub] = useState<UiSessionHub | undefined>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let release: (() => void) | undefined;
    let booting = true;
    setHub(undefined); setError(false);
    const url = new URL('/api/workbench/kernel', window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    void (async () => {
      const kernel = await connectWsClient(url.toString());
      const sessionHub = new UiSessionHub({ client: new DuyaSessionClient(kernel) });
      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        kernel.close();
        void sessionHub.dispose().catch(() => {});
      };
      release = dispose;
      if (cancelled) { dispose(); return; }
      const summaries = await sessionHub.refreshSummaries();
      if (cancelled) { dispose(); return; }
      if (summaries[0]) await sessionHub.openOrFocus(summaries[0].actorId);
      if (cancelled) { dispose(); return; }
      setHub(sessionHub);
    })().catch(() => { release?.(); if (!cancelled) setError(true); }).finally(() => {
      booting = false;
      if (cancelled) release?.();
    });
    return () => { cancelled = true; if (!booting) release?.(); };
  }, [attempt]);

  const chinese = navigator.language.toLowerCase().startsWith("zh");
  return <WorkbenchSurface product="web">
    {error && <div role="alert" className="p-2 text-xs text-[var(--error)]">{chinese ? "无法连接 Kernel" : "Kernel unavailable"} <button type="button" onClick={() => setAttempt((value) => value + 1)}>{chinese ? "重试" : "Retry"}</button></div>}
    <UiWorkbenchLoader loadPayload={loadPayload} activateOptions={options} locale={navigator.language} hub={hub} />
  </WorkbenchSurface>;
}
