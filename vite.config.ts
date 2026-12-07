import { defineConfig } from 'vite';

/**
 * COOP/COEP headers are mandatory: SharedArrayBuffer (and therefore the whole
 * Atomics-based control plane between Main Thread / Workers / AudioWorklet)
 * is only exposed to cross-origin-isolated documents.
 * Spec §1 "Dev Server Requirement".
 */
const isolationHeaders: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  // Relative base: the production bundle must work both at a GitHub Pages
  // project subpath (https://<user>.github.io/video-editor/) and served from
  // a domain root. Dev/preview keep serving from "/".
  base: './',
  server: {
    headers: isolationHeaders,
  },
  preview: {
    headers: isolationHeaders,
  },
  // Module workers: Chrome supports `new Worker(url, { type: 'module' })`,
  // which keeps top-level await + ESM imports working inside workers.
  worker: {
    format: 'es',
  },
  build: {
    target: 'esnext',
    sourcemap: true,
  },
});
