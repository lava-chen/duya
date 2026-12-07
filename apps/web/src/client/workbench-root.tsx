import codingManifest from "@duya/agent-coding/duya-plugin.json" with { type: "json" };
import codingIcon from "@duya/agent-coding/icon.png?inline";
import coordinatorManifest from "@duya/agent-coordinator/duya-plugin.json" with { type: "json" };
import notebookManifest from "@duya/agent-notebook/duya-plugin.json" with { type: "json" };
import "@duya/ui/styles.css";
import React from "react";
import { ProductHost, type ConnectHost } from "@duya/client/host";
import type { HostBridge } from "@duya/ui";
import { connectWsClient } from "@duya-ai/client-sdk/ws";

const connect: ConnectHost = async ({ external }) => {
  if (!external) return undefined;
  const url = new URL(external.address);
  if (url.protocol !== "ws:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      !url.port || url.username || url.password || url.hash || url.search || url.pathname !== "/" ||
      !/^[a-f0-9]{64}$/i.test(external.token)) {
    throw new Error("Use a protected loopback WS address and the Kernel's 64-hex token.");
  }
  return {
    kernel: await connectWsClient(url.href, { token: external.token }),
    mode: "external",
    address: url.href,
  };
};

const bridge: HostBridge = {
  async openExternal(address) {
    const url = new URL(address);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Only HTTP(S) links can be opened");
    }
    window.open(url.href, "_blank", "noopener,noreferrer");
  },
};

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

export function WebWorkbenchRoot() {
  return <ProductHost target="web" connect={connect} bridge={bridge} bundledPlugins={bundledPlugins} />;
}
