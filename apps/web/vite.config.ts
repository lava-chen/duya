import { bundledUiPlugins } from "../../scripts/vite-bundled-plugins";
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMarketplaceCatalogHandler } from "./src/server/marketplace-catalog";
import { defineConfig } from 'vite';

const webRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: webRoot,
  publicDir: false,
  plugins: [react(), bundledUiPlugins(webRoot, "web"), {
    name: "duya-web-marketplace-catalog",
    configureServer({ middlewares }) {
      const marketplace = createMarketplaceCatalogHandler();
      middlewares.use((request, response, next) => {
        void marketplace(request, response).then(handled => { if (!handled) next(); }, next);
      });
    },
  }],
  css: { postcss: path.resolve(webRoot, '../../agents/coding') },
  base: '/',
  build: {
    outDir: path.resolve(webRoot, 'dist/client'),
    emptyOutDir: true,
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
  },
});
