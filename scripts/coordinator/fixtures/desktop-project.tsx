import React from "react";
import { createRoot } from "react-dom/client";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import { parsePluginManifest } from "@duya/plugin";
import "@duya/ui/styles.css";
import { ProductHost } from "../../../packages/client/src/browser-host/product-host";
import { coordinatorUi } from "@duya/agent-coordinator/ui";
import manifest from "@duya/agent-coordinator/duya-plugin.json";
import codingManifest from "@duya/agent-coding/duya-plugin.json";
const coordinator = parsePluginManifest(manifest);
const coding = parsePluginManifest(codingManifest);

const fixture = (window as unknown as { fixture: { wsUrl: string; token: string; folder: string } }).fixture;
const connect = async () => ({
  kernel: await connectWsClient(fixture.wsUrl, { token: fixture.token }),
  mode: "embedded" as const, address: fixture.wsUrl, canCreateLocalSessions: true,
});
createRoot(document.querySelector("#root")!).render(<ProductHost target="desktop" connect={connect}
  bundledPlugins={[{ manifest: coordinator, contractManifest: coordinator, load: async () => coordinatorUi },
    { manifest: coding, contractManifest: coding, load: async () => coordinatorUi }]}
  bridge={{ chooseDirectory: async () => fixture.folder, openExternal: async () => {} }} />);
