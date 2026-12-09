import { bundledUiPlugins } from "../../scripts/vite-bundled-plugins";
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const repoRoot = path.resolve(__dirname, '../..');

export default defineConfig(({ command }) => ({
  root: process.env.DUYA_MOCK_UI === '1' ? repoRoot : __dirname,
  publicDir: false,
  cacheDir: path.join(repoRoot, '.cache', process.env.DUYA_MOCK_UI === '1' ? 'vite-mock' : 'vite-desktop'),
  plugins: [react(), bundledUiPlugins(__dirname, "desktop")],
  css: { postcss: path.join(repoRoot, 'agents/coding') },
  base: './',
  resolve: {
    // Resolve `.ts` before `.js` so the dev server always picks up the
    // latest source, not the stale `src/**/*.js` artifacts that are
    // committed alongside `.ts` files. Without this, Vite's default
    // extensions order (`['.mjs', '.js', '.mts', '.ts', ...]`) makes
    // it match the older compiled `.js` first — and any newly-added
    // i18n keys or other source changes silently don't reach the
    // browser until the `.js` artifacts are regenerated.
    extensions: ['.mjs', '.mts', '.ts', '.tsx', '.js', '.jsx', '.json'],
    alias: [
      // Reload the host along with Coding UI in dev. Its built dist modules are deliberately not watched.
      ...(command === 'serve' ? [{
        find: /^@duya\/client\/host$/,
        replacement: path.resolve(repoRoot, './packages/client/src/browser-host/index.ts'),
      }] : []),
      { find: '@', replacement: path.resolve(repoRoot, './packages/ui/src') },
      { find: '@duya/ui/styles.css', replacement: path.resolve(repoRoot, './packages/ui/src/styles/index.css') },
      { find: /^@duya\/ui\/(.*)$/, replacement: path.resolve(repoRoot, './packages/ui/src') + '/$1' },
      { find: '@duya/ui', replacement: path.resolve(repoRoot, './packages/ui/src/index.ts') },
    ],
  },
  // Scan the Workbench entry rather than obsolete legacy UI/SDK imports.
  optimizeDeps: {
    entries: ['index.html'],
    include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
    exclude: ['node-pty', 'better-sqlite3'],
  },
  build: {
    outDir: path.join(__dirname, 'dist'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 500,
    minify: 'terser',
    cssMinify: true,
    rollupOptions: {
      onwarn(warning, warn) {
        // Zod's explanatory prose mentions @__PURE__; these are not optimizer hints.
        if (
          warning.code === 'INVALID_ANNOTATION' &&
          /\/node_modules\/zod\/v4\/core\/(?:regexes|util)\.js$/.test(warning.id?.replaceAll('\\', '/') ?? '') &&
          /esbuild will not drop a `@__PURE__` call|Wrapped in a `@__PURE__` IIFE/.test(warning.message)
        ) return;
        warn(warning);
      },
      input: {
        // Main DUYA renderer entry.
        main: path.resolve(__dirname, 'index.html'),
      },
      output: {
        manualChunks(id) {
          // React core
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/')) {
            return 'vendor-react';
          }
          // UI component libraries
          if (
            id.includes('node_modules/antd') ||
            id.includes('node_modules/@phosphor-icons/react')
          ) {
            return 'vendor-ui';
          }
          // Animation and motion
          if (id.includes('node_modules/framer-motion')) {
            return 'vendor-motion';
          }
          // Markdown and code highlighting
          if (
            id.includes('node_modules/react-markdown') ||
            id.includes('node_modules/react-syntax-highlighter') ||
            id.includes('node_modules/remark-gfm')
          ) {
            return 'vendor-markdown';
          }
          // State management
          if (id.includes('node_modules/zustand')) {
            return 'vendor-state';
          }
        },
      },
    },
  },
  server: {
    port: 3000,
    // Never cache dev responses: Vite's module ETag is derived from the
    // source file (size + mtime), NOT the transformed output, so a renderer
    // disk cache can revalidate 304 and keep serving a stale transform that
    // references an old `?v=<optimize hash>` — which 404s after a Vite
    // restart re-optimizes deps with a different hash. `no-store` forces
    // every reload to fetch fresh transforms and stays consistent with the
    // current optimize hash.
    headers: {
      'Cache-Control': 'no-store',
    },
    // Bind explicitly to IPv4 loopback so Electron (which resolves
    // "localhost" to IPv6 first on some Windows hosts) can reach the
    // dev server without falling back to a file:// error page. Set
    // DUYA_VITE_HOST to override (e.g. "0.0.0.0" for LAN testing).
    host: process.env.DUYA_VITE_HOST ?? '127.0.0.1',
    // DUYA_NO_HMR=1 disables HMR entirely: file edits (e.g. from a
    // background agent working in the same repo) no longer hot-swap
    // components or trigger a full page reload. The renderer stays on
    // the already-loaded bundle; press Ctrl+R to reload and fetch the
    // fresh modules on demand.
    hmr: process.env.DUYA_NO_HMR === '1' ? false : undefined,
    watch: {
      // The E2E runner creates per-namespace userData directories under
      // the repo root; watching them races with locked Chromium cache
      // files and can crash the dev server on Windows.
      // Build outputs are excluded too: `electron:dev` regenerates
      // dist-electron/ and (after packaging)
      // release/ on every start, and a background agent editing code
      // triggers rescan after each build. Watching these multi-GB trees
      // on Windows pins the Vite event loop (page requests time out for
      // minutes) — the renderer only ever needs src/ and packages/*/src.
      ignored: [
        '**/.e2e-userdata/**',
        '**/node_modules/**',
        '**/.git/**',
        '**/.mimosa/**',
        '**/.claude/**',
        '**/.cache/**',
        '**/dist/**',
        '**/dist-electron/**',
        '**/release/**',
        '**/build/**',
        '**/storybook-static/**',
        '**/docs/**',
        '**/coverage/**',
      ],
    },
    // Kick off dep optimization + transform of the entry / hot
    // modules as soon as the server boots, not when the browser
    // first requests them. Cuts the perceived "cold start" by the
    // time it normally takes esbuild to crawl the import graph
    // after the first request.
    //
    // Disabled: on this Windows machine the pre-warm scan of the
    // entry module graph does synchronous filesystem work that
    // stalls the event loop under slow disk IO, making every page
    // request time out for minutes. Browser requests trigger the
    // same transform on demand at acceptable speed.
    // warmup: {
    //   clientFiles: [
    //     './index.html',
    //     './src/main.tsx',
    //     './src/App.tsx',
    //     './src/styles/globals.css',
    //   ],
    // },
  },
}));
