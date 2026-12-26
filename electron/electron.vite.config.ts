import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { build as esbuildBuild } from 'esbuild';
import fs from 'node:fs';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const rendererRoot = path.resolve(projectRoot, 'renderer');
const DEV_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:5173 ws://localhost:5173",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Sandbox preloads (sandbox: true) can only require('electron') and a tiny builtin
 * whitelist; relative require('./chunks/...') fails and leaves window.pss undefined.
 * Always emit single self-contained preload files after electron-vite build.
 */
const inlineSandboxPreloads = () => ({
  name: 'inline-sandbox-preloads',
  apply: 'build' as const,
  async closeBundle() {
    const preloadOut = path.resolve(projectRoot, 'out/preload');
    const entries: Array<[string, string]> = [
      ['preload.ts', 'index.cjs'],
      ['preload-diagnostics.ts', 'diagnostics.cjs'],
    ];
    for (const [src, dest] of entries) {
      await esbuildBuild({
        entryPoints: [path.resolve(projectRoot, src)],
        outfile: path.resolve(preloadOut, dest),
        bundle: true,
        platform: 'node',
        target: 'node20',
        format: 'cjs',
        external: ['electron'],
        sourcemap: false,
        logLevel: 'warning',
      });
    }
    fs.rmSync(path.resolve(preloadOut, 'chunks'), { recursive: true, force: true });
  },
});

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: path.resolve(projectRoot, 'main.ts') },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin(), inlineSandboxPreloads()],
    build: {
      rollupOptions: {
        input: {
          index: path.resolve(projectRoot, 'preload.ts'),
          diagnostics: path.resolve(projectRoot, 'preload-diagnostics.ts'),
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
          chunkFileNames: 'chunks/[name]-[hash].cjs',
        },
      },
    },
  },
  renderer: {
    root: rendererRoot,
    resolve: {
      alias: {
        '@shared': path.resolve(projectRoot, 'src/shared'),
      },
    },
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      headers: { 'Content-Security-Policy': DEV_CSP },
    },
    build: {
      rollupOptions: {
        input: {
          main: path.resolve(rendererRoot, 'index.html'),
          diagnostics: path.resolve(rendererRoot, 'diagnostics.html'),
        },
      },
    },
  },
});
