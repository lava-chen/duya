# Minimal Duya workbench UI plug-in

Copy this directory and choose a unique plug-in ID and display name in `duya-plugin.json`. The manifest uses the existing plug-in format; its `contributes.ui` section only points to the entry and selects host targets. Edit the JSON block in `index.html` to set your view IDs, titles, text, and optional theme colors. These values are **not** repeated in the manifest.

| Contribution | Where it appears in Coding |
| --- | --- |
| `workbench.panel/v1` | Panel action beside Files and Changes after opening a session |
| `workbench.sidebar/v1` | Workbench sidebar section |
| `tokens.accent` | Workbench accent color, if the active Harness accepts plugin colors |

No package manager, build step, React imports, or Kernel code is required for the static template. The HTML entry is a container for JSON data, not a script entry point. This example cannot read documents, send messages, or edit files.

## Try it locally

Copy `duya-plugin.json` and `index.html` into a new directory under `plugins/` inside your active Duya data root. For an isolated development run, run this from an existing checkout:

```sh
export DUYA_DATA_ROOT="$(mktemp -d)"
mkdir -p "$DUYA_DATA_ROOT/plugins/workbench-demo"
cp docs/examples/workbench-ui-plugin/{duya-plugin.json,index.html} "$DUYA_DATA_ROOT/plugins/workbench-demo/"
npm run -w @duya/desktop dev
```

Open Coding and check the sidebar and accent. Open a Coding session to use **Demo panel**. In **Plugin Hub → Plug-ins → Workbench demo**, turn off **Enable plug-in** to check that the views and color are removed. If changing the entry during development, refresh the plugin list to reload it.

The example supports only the existing, bounded static UI contract. Interactive resource extensions are a separate capability and do not acquire access merely by adding a declaration.
