import { resolve } from 'node:path';

import { defineConfig } from 'vite';

import { SIGNER_SECURITY_HEADERS } from './src/security-policy.ts';

export default defineConfig({
  base: '/',
  build: {
    manifest: true,
    modulePreload: { polyfill: false },
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      input: {
        launch: resolve(import.meta.dirname, 'extension-wallet/v1/index.html'),
        resume: resolve(import.meta.dirname, 'extension-wallet/v1/resume/index.html'),
      },
    },
  },
  preview: {
    headers: SIGNER_SECURITY_HEADERS,
    host: '127.0.0.1',
  },
});
