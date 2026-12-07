import { bundledUiPlugins } from "../../scripts/vite-bundled-plugins";
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const webRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: webRoot,
  publicDir: false,
  plugins: [react(), bundledUiPlugins(webRoot, "web")],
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
