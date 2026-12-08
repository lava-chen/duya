import assert from "node:assert/strict";
import fs from "node:fs";
const main = new URL("../src/main/", import.meta.url);
const expected = ["index.ts", "ipc.ts", "kernel-host.ts", "menu-actions.ts", "menu.ts", "window.ts"];
assert.deepEqual(fs.readdirSync(main).sort(), expected);
const source = expected.map(name => fs.readFileSync(new URL(name, main), "utf8")).join("\n");
const marketplaceImports = [
  'import { createMarketplaceService, marketplaceSkillMounts } from "@duya/plugin/node";',
  'import type { MarketplacePort } from "@duya/plugin";',
];
const platformOnly = marketplaceImports.reduce((text, line) => {
  assert.ok(text.includes(line), `Expected bounded marketplace import: ${line}`);
  return text.replace(line, "");
}, source);
assert.doesNotMatch(platformOnly, /from ["']@duya\/|better-sqlite3|node-pty|workbench-kernel|modelPreferences/);
const bridge = fs.readFileSync(new URL("../src/shared/ipc-contract.ts", import.meta.url), "utf8");
const channels = [...bridge.matchAll(/"(?:kernel|dialog|shell|app|marketplace):[^"]+"/g)].map(m=>m[0]);
assert.deepEqual(channels.map(channel => JSON.parse(channel)).sort(), [
  "app:getMeta", "app:menuAction", "app:setThemeSource", "dialog:pickDirectory",
  "kernel:getEndpoint", "kernel:restart", "marketplace:install", "marketplace:list", "marketplace:skillMounts", "shell:openExternal",
]);
assert.doesNotMatch(bridge, /stream|journal|workbench-kernel|file:|git:|pty:/);
console.log("Verified 6 native files and 10 named control-plane IPC channels.");
