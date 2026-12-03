import React, { lazy, Suspense } from "react";

const WorkbenchRoot = lazy(() => import("./workbench-root"));

export function DesktopRoot({ onReady }: { onReady: () => void }) {
  return <Suspense fallback={null}><WorkbenchRoot onReady={onReady} /></Suspense>;
}
