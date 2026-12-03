import React from "react";
import ReactDOM from "react-dom/client";
import { DesktopRoot } from "./desktop-root";

function hideBootSplash() {
  document.getElementById("duya-boot-splash")?.setAttribute("data-hidden", "true");
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <DesktopRoot onReady={hideBootSplash} />
  </React.StrictMode>,
);
