import postcss from "postcss";

const globalAtRules = /^(?:font-face|keyframes|-webkit-keyframes|property|counter-style)$/i;
const legacyRoot = /(^|,\s*)(?:html\s+body|:root|:host|html|body)(?=[\s.:[#>,+~)]|$)/g;

// Keep the legacy Tailwind foundation and third-party terminal rules inside the workbench.
export function scopeWorkbench() {
  return {
    postcssPlugin: "duya-scope-workbench",
    OnceExit(root, { result }) {
      const source = (result.opts.from ?? "").split("?")[0].replaceAll("\\", "/");
      if (!source.endsWith("/ui/workbench/workbench.css") && !source.endsWith("/xterm/css/xterm.css")) return;

      root.walkRules(rule => {
        for (let parent = rule.parent; parent; parent = parent.parent) {
          if (parent.type === "atrule" && globalAtRules.test(parent.name)) return;
        }
        rule.selector = rule.selector.replace(legacyRoot, "$1:scope");
      });
      const resetLayer = postcss.atRule({ name: "layer", params: "duya.reset" });
      const resetScope = postcss.atRule({ name: "scope", params: '([data-duya-plugin="builtin:duya-coding"] [data-duya-workbench])' });
      const layer = postcss.atRule({ name: "layer", params: "duya.plugin" });
      const scope = postcss.atRule({ name: "scope", params: '([data-duya-plugin="builtin:duya-coding"] [data-duya-workbench])' });
      // Font and animation definitions do not select elements; keep them at layer level.
      // Leave the original rule order intact for declarations inside the workbench.
      for (const node of [...root.nodes]) {
        if (node.type === "atrule" && globalAtRules.test(node.name)) layer.append(node);
        // Preflight must stay in the lowest layer, otherwise it outranks `duya.primitives`
        // and wipes the foundation geometry (menu padding, item radius, row height).
        // Tailwind emits it as `base` for a bare import and as `duya.reset` when the
        // stylesheet imports `tailwindcss/preflight.css` with an explicit `layer()`.
        else if (node.type === "atrule" && node.name === "layer"
          && (node.params === "base" || node.params === "duya.reset") && node.nodes) {
          resetScope.append(...node.nodes);
          node.remove();
        } else scope.append(node);
      }
      if (resetScope.nodes?.length) {
        resetLayer.append(resetScope);
        root.append(resetLayer);
      }
      layer.append(scope);
      root.append(layer);
    },
  };
}
