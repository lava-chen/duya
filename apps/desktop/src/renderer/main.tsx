import codingManifest from "@duya/agent-coding/duya-plugin.json" with { type: "json" };
import "@duya/ui/styles.css";
import "./window-chrome.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { ProductHost } from "@duya/client/host";
import { bridge, connect } from "./host";

const bundledPlugins = [{
  manifest: codingManifest,
  icon: "coding" as const,
  load: () => import("@duya/agent-coding/ui").then(module => module.codingUi),
}];
const mount = document.getElementById("root");
if (!mount) throw new Error("Desktop root not found");
createRoot(mount).render(<ProductHost target="desktop" connect={connect} bridge={bridge} bundledPlugins={bundledPlugins} />);
