import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const uiSource = path.resolve(webRoot, '../../packages/ui/src');

export default defineConfig({
  root: webRoot,
  publicDir: path.resolve(webRoot, '../../packages/ui/public'),
  plugins: [react()],
  css: { postcss: path.resolve(webRoot, '../../packages/ui') },
  base: '/',
  resolve: {
    extensions: ['.mjs', '.mts', '.ts', '.tsx', '.js', '.jsx', '.json'],
    alias: [
      { find: /^@\/(.*)$/, replacement: `${uiSource}/$1` },
      { find: '@duya/ui/styles.css', replacement: path.join(uiSource, 'styles/index.css') },
      { find: '@duya/ui/workbench.css', replacement: path.join(uiSource, 'styles/workbench.css') },
      { find: '@duya/ui/runtime', replacement: path.join(uiSource, 'runtime/index.ts') },
      { find: '@duya/ui/extensions', replacement: path.join(uiSource, 'extensions/index.ts') },
      { find: /^@duya\/ui$/, replacement: path.join(uiSource, 'index.ts') },
    ],
  },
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
