import codingManifest from "@duya/agent-coding/duya-plugin.json" with { type: "json" };
import codingIcon from "@duya/agent-coding/icon.png?inline";
import coordinatorManifest from "@duya/agent-coordinator/duya-plugin.json" with { type: "json" };
import notebookManifest from "@duya/agent-notebook/duya-plugin.json" with { type: "json" };
import "@duya/ui/styles.css";
import "./window-chrome.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { ProductHost } from "@duya/client/host";
import { bridge, connect } from "./host";

const bundledPlugins = [
  {
    manifest: codingManifest,
    assets: { [codingManifest.contributes.ui.icon]: codingIcon },
    load: () => import("@duya/agent-coding/ui").then(module => module.codingUi),
  },
  {
    manifest: {
      id: coordinatorManifest.id,
      name: coordinatorManifest.name,
      description: coordinatorManifest.description,
      agent: { harnessName: coordinatorManifest.agent.harnessName },
    },
    load: () => import("@duya/agent-coordinator/ui").then(module => module.coordinatorUi),
  },
  {
    manifest: {
      id: notebookManifest.id,
      name: notebookManifest.name,
      description: notebookManifest.description,
      agent: { harnessName: notebookManifest.agent.harnessName },
    },
    load: () => import("@duya/agent-notebook/ui").then(module => module.notebookUi),
  },
];
void window.duyaHost?.app.getMeta().then(({ platform }) => {
  document.documentElement.dataset.duyaWindowPlatform = platform;
}).catch(() => {});
const mount = document.getElementById("root");
if (!mount) throw new Error("Desktop root not found");
createRoot(mount).render(<ProductHost target="desktop" connect={connect} bridge={bridge} bundledPlugins={bundledPlugins} />);
