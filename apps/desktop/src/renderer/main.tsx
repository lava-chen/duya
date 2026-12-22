import { bundledPlugins } from "virtual:duya-bundled-ui";
import "@duya/ui/styles.css";
import "./window-chrome.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { ProductHost } from "@duya/client/host";
import { bridge, connect } from "./host";


void window.duyaHost?.app.getMeta().then(({ platform }) => {
  document.documentElement.dataset.duyaWindowPlatform = platform;
}).catch(() => {});
const mount = document.getElementById("root");
if (!mount) throw new Error("Desktop root not found");
createRoot(mount).render(<ProductHost target="desktop" connect={connect} bridge={bridge} marketplace={window.duyaHost?.marketplace} localHarnesses={window.duyaHost?.localHarnesses} remoteMcp={window.duyaHost?.remoteMcp} skillManager={window.duyaHost?.skills} modelCatalog={window.duyaHost?.modelCatalog} protectedSession={window.duyaHost?.protectedSession} pluginService={window.duyaHost?.pluginService} marketplaceSkillMounts={window.duyaHost?.marketplaceSkillMounts} bundledPlugins={bundledPlugins} />);
