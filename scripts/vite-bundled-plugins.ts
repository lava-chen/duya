import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin } from "vite";

const moduleId = "virtual:duya-bundled-ui";
const resolvedModuleId = `\0${moduleId}`;

/** Link trusted, explicitly bundled UI entries at build time, not user-supplied modules. */
export function bundledUiPlugins(root: string, target: "desktop" | "web"): Plugin {
  return {
    name: "duya-bundled-ui",
    resolveId(id) {
      return id === moduleId ? resolvedModuleId : undefined;
    },
    async load(id) {
      if (id !== resolvedModuleId) return;
      const { parsePluginManifest } = await import("@duya/plugin");
      const { resolvePluginEntryPath } = await import("@duya/plugin/node");
      const packagePath = path.join(root, "package.json");
      this.addWatchFile(packagePath);
      const require = createRequire(packagePath);
      const config = JSON.parse(readFileSync(packagePath, "utf8")) as { duya?: { bundledPlugins?: string[] } };
      const imports: string[] = [];
      const entries: string[] = [];
      const seen = new Set<string>();
      for (const name of config.duya?.bundledPlugins ?? []) {
        const filename = require.resolve(`${name}/duya-plugin.json`);
        this.addWatchFile(filename);
        const dir = path.dirname(filename);
        const manifest = parsePluginManifest(JSON.parse(readFileSync(filename, "utf8")));
        const ui = manifest.contributes?.ui;
        if (!ui?.targets.includes(target) || ui.trustTier !== "in-process-trusted") continue;
        if (seen.has(manifest.id)) throw new Error(`Duplicate bundled plugin: ${manifest.id}`);
        seen.add(manifest.id);
        const entry = resolvePluginEntryPath(dir, ui.entry);
        if (!entry) throw new Error(`Missing or invalid bundled UI entry for ${manifest.id}`);
        const icon = ui.icon && resolvePluginEntryPath(dir, ui.icon);
        const index = entries.length;
        if (icon) imports.push(`import icon${index} from ${JSON.stringify(icon.replaceAll("\\", "/") + "?inline")};`);
        const metadata = {
          id: manifest.id, name: manifest.name, description: manifest.description, version: manifest.version,
          agent: manifest.agent && { harnessName: manifest.agent.harnessName ?? manifest.agent.name },
          contributes: { ui: { icon: ui.icon, settingsOnly: ui.settingsOnly } },
        };
        entries.push(`{
          manifest: ${JSON.stringify(metadata)},
          contractManifest: ${JSON.stringify(manifest)},
          load: () => import(${JSON.stringify(entry.replaceAll("\\", "/"))}).then(module => module.default),
          ${icon ? `assets: { [${JSON.stringify(ui.icon)}]: icon${index} },` : ""}
        }`);
      }
      return [...imports, `export const bundledPlugins = [${entries.join(",")}];`].join("\n");
    },
  };
}
