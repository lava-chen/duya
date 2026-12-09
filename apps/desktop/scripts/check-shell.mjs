import assert from "node:assert/strict";
import fs from "node:fs";

const main = new URL("../src/main/", import.meta.url);
const allowedImports = {
  "connector-owner.ts": [],
  "github-connector.ts": [],
  "index.ts": [],
  "ipc.ts": ["@duya-ai/client-sdk", "@duya/client/host", "@duya/plugin", "@duya/plugin/node"],
  "kernel-host.ts": [],
  "menu-actions.ts": [],
  "menu.ts": [],
  "remote-mcp.ts": ["@duya-ai/client-sdk", "@duya/client/host"],
  "skills.ts": ["@duya/plugin", "@duya/plugin/node"],
  "window.ts": [],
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
assert.deepEqual(channels, [
  "app:getMeta", "app:menuAction", "app:setThemeSource", "dialog:pickDirectory",
  "kernel:getEndpoint", "kernel:restart",
  "marketplace:install", "marketplace:list", "marketplace:listSkills", "marketplace:readSkill", "marketplace:skillMounts",
  "models:activate", "models:catalog", "models:enabled",
  "remote-mcp:connect", "remote-mcp:disconnect", "remote-mcp:github-mode", "remote-mcp:list", "remote-mcp:reconnect",
  "shell:openExternal", "skills:list", "skills:open", "skills:read", "skills:setEnabled", "skills:uninstallPersonal",
]);
assert.doesNotMatch(bridge, /stream|journal|workbench-kernel|file:|git:|pty:/);
console.log(`Verified ${Object.keys(allowedImports).length} native files and ${channels.length} named control-plane IPC channels.`);
