import assert from "node:assert/strict";
import fs from "node:fs";

const main = new URL("../src/main/", import.meta.url);
// Explicit allowlist for the current native shell. Keep policy in client/harness
// packages and review each new privileged import or IPC channel deliberately.
const allowedImports = {
  "bundled-harnesses.ts": ["@duya-ai/client-sdk/ws", "@duya/plugin", "@duya/plugin/node"],
  "generic-harness-session.ts": ["@duya/plugin/node", "@duya/plugin/session"],
  "installed-app-ipc.ts": ["@duya-ai/client-sdk/app", "@duya-ai/protocol"],
  "linux-app-control.ts": ["@duya-ai/client-sdk/app", "@duya-ai/protocol", "@duya/client/host"],
  "local-harness.ts": ["@duya/client/host"],
  "packaged-profile.ts": [],
  "provider-worker-launch.ts": [],
  "coding-artifact-actions.ts": ["@duya-ai/client-sdk/ws"],
  "coding-permissions.ts": ["@duya/agent-coding/permissions"],
  "coding-session-git.ts": ["@duya-ai/client-sdk/ws", "@duya-ai/protocol", "@duya/plugin/session"],
  "coding-titles.ts": ["@duya-ai/client-sdk", "@duya/client/host"],
  "connector-owner.ts": [],
  "connector-registry.ts": ["@duya/client/host", "@duya/plugin/node"],
  "coordinator-thread-git.ts": ["@duya-ai/client-sdk/ws"],
  "github-connector.ts": [],
  "index.ts": [],
  "ipc.ts": [
    "@duya-ai/client-sdk", "@duya-ai/client-sdk/models", "@duya/agent-coding/duya-plugin.json",
    "@duya/agent-coordinator/duya-plugin.json", "@duya/agent-dreaming/duya-plugin.json",
    "@duya/agent-live/duya-plugin.json", "@duya/agent-notebook/duya-plugin.json",
    "@duya/client", "@duya/client/host", "@duya/plugin",
    "@duya/plugin/node", "@duya/plugin/session",
  ],
  "kernel-host.ts": ["@duya-ai/protocol"],
  "local-harnesses.ts": ["@duya-ai/client-sdk", "@duya/client/host", "@duya/plugin/node"],
  "memory-evidence.ts": ["@duya-ai/protocol", "@duya/agent-dreaming/session-evidence", "@duya/client/host"],
  "memory-service.ts": [
    "@duya-ai/client-sdk/ws", "@duya-ai/protocol", "@duya-ai/protocol", "@duya/agent-coding/duya-plugin.json",
    "@duya/agent-coding/isolation", "@duya/agent-coding/session-evidence",
    "@duya/agent-dreaming/auto-policy", "@duya/agent-dreaming/auto-publish-policy",
    "@duya/agent-dreaming/auto-scheduler", "@duya/agent-dreaming/duya-plugin.json",
    "@duya/agent-dreaming/host-service", "@duya/agent-dreaming/host-session",
    "@duya/agent-dreaming/reflect-runtime", "@duya/agent-dreaming/scope",
    "@duya/agent-dreaming/store", "@duya/client", "@duya/client/host", "@duya/plugin",
    "@duya/plugin/node", "@duya/plugin/session",
  ],
  "menu-actions.ts": [],
  "menu.ts": [],
  "node-runtime.ts": [],
  "remote-mcp.ts": ["@duya-ai/client-sdk", "@duya/client/host"],
  "session-recovery-queue.ts": ["@duya-ai/protocol"],
  "skills.ts": ["@duya/plugin", "@duya/plugin/node"],
  "window.ts": [],
  "workspace-codegraph.ts": ["@duya-ai/client-sdk", "@duya/client/host"],
};

assert.deepEqual(fs.readdirSync(main).filter(name => !name.endsWith(".test.ts")).sort(), Object.keys(allowedImports).sort());
for (const [name, allowed] of Object.entries(allowedImports)) {
  const source = fs.readFileSync(new URL(name, main), "utf8");
  const imports = [...source.matchAll(/(?:from\s+|import\s*(?:\(\s*)?)["'](@duya(?:-ai)?\/[^"']+)["']/g)]
    .map(match => match[1]).sort();
  assert.deepEqual(imports, allowed, `Unexpected Duya imports in Desktop Main: ${name}`);
  assert.doesNotMatch(source, /better-sqlite3|node-pty|workbench-kernel|modelPreferences/);
}

const bridge = fs.readFileSync(new URL("../src/shared/ipc-contract.ts", import.meta.url), "utf8");
const declarations = bridge.slice(bridge.indexOf("export const ipc ="));
const channels = [...declarations.matchAll(/["']([\w-]+:[\w-]+)["']/g)].map(match => match[1]).sort();
assert.equal(new Set(channels).size, channels.length, "IPC channels must be unique");
assert.deepEqual(channels, [
  "app:getMeta", "app:menuAction", "app:setThemeSource", "dialog:pickDirectory",
  "harnesses:inspect", "harnesses:install", "harnesses:installWithDialog", "harnesses:list",
  "harnesses:mutate", "harnesses:setEnabled", "harnesses:sync", "harnesses:uninstall",
  "installed-app:op", "installed-app:open",
  "kernel:getEndpoint", "kernel:restart",
  "marketplace:install", "marketplace:list", "marketplace:listSkills", "marketplace:readSkill", "marketplace:skillMounts",
  "models:activate", "models:capabilities", "models:catalog", "models:enabled",
  "plugins:service",
  "remote-mcp:connect", "remote-mcp:disconnect", "remote-mcp:list", "remote-mcp:reconnect", "remote-mcp:write-mode",
  "sessions:protectedCreate", "shell:openExternal", "skills:list", "skills:open", "skills:read", "skills:setEnabled", "skills:uninstallPersonal",
]);
assert.doesNotMatch(bridge, /stream|journal|workbench-kernel|file:|git:|pty:/);
console.log(`Verified ${Object.keys(allowedImports).length} native files and ${channels.length} named control-plane IPC channels.`);
