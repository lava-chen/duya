import React from "react";
import { createRoot } from "react-dom/client";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import { ProductHost, type BundledUiPlugin } from "../../packages/client/src/browser-host/product-host";
import { CodingSettings, useCodingRawConversation } from "../../agents/coding/src/ui/coding-settings";
import { NotebookSettings } from "../../agents/notebook/src/ui/notebook-settings";
import { SettingsSection } from "@duya/ui/settings";

const fixture = (window as Window & { fixture?: { wsUrl: string; token: string; theme: string } }).fixture!;
localStorage.setItem("duya.lastHarness", "builtin:duya-coding");
localStorage.setItem("duya.theme", new URLSearchParams(location.search).get("theme") ?? fixture.theme);
localStorage.setItem("duya.locale", "en");

const coding = "builtin:duya-coding";
const notebook = "builtin:duya-notebook";
const background = "builtin:settings-only-fixture";
function CodingFixtureView() {
  return <p>{useCodingRawConversation() ? "Raw entries active" : "Grouped conversation active"}</p>;
}
const plugins: readonly BundledUiPlugin[] = [
  { manifest: { id: coding, name: "Coding", version: "0.1.0", agent: { harnessName: "duya-coding" } },
    load: async () => ({ id: coding, name: "Coding", View: CodingFixtureView, SettingsView: CodingSettings }) },
  { manifest: { id: background, name: "Background", version: "0.1.0",
    contributes: { ui: { settingsOnly: true } } },
    load: async () => ({ id: background, name: "Background", SettingsView: () => <SettingsSection title="Background service settings"><p>Configuration only</p></SettingsSection> }) },
  { manifest: { id: notebook, name: "Notebook", version: "0.1.0", agent: { harnessName: "duya-notebook" } },
    load: async () => ({ id: notebook, name: "Notebook", View: () => <p>Notebook workspace</p>, SettingsView: NotebookSettings }) },
];
const connect = async () => ({ mode: "embedded" as const, address: fixture.wsUrl,
  kernel: await connectWsClient(fixture.wsUrl, { token: fixture.token }) });
createRoot(document.getElementById("root")!).render(<ProductHost target="desktop" connect={connect}
  bundledPlugins={plugins} bridge={{ async openExternal() {} }} />);
