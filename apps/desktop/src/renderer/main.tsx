import { bundledPlugins } from "virtual:duya-bundled-ui";
import "@duya/ui/styles.css";
import "./window-chrome.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { ProductHost } from "@duya/client/host";
import { bridge, connect } from "./host";


const mount = document.getElementById("root");
if (!mount) throw new Error("Desktop root not found");
const root = createRoot(mount);
function render(installedAppControl = false) {
  root.render(<ProductHost target="desktop" connect={connect} bridge={bridge}
    installedApps={installedAppControl ? window.duyaHost?.installedApps : undefined}
    localHarnesses={window.duyaHost?.localHarnesses} marketplace={window.duyaHost?.marketplace}
    remoteMcp={window.duyaHost?.remoteMcp} skillManager={window.duyaHost?.skills}
    modelCatalog={window.duyaHost?.modelCatalog} protectedSession={window.duyaHost?.protectedSession}
    pluginService={window.duyaHost?.pluginService} marketplaceSkillMounts={window.duyaHost?.marketplaceSkillMounts}
    bundledPlugins={bundledPlugins} />);
}
render();
void window.duyaHost?.app.getMeta().then(({ platform, installedAppControl }) => {
  document.documentElement.dataset.duyaWindowPlatform = platform;
  if (installedAppControl === true) render(true);
}).catch(() => {});
