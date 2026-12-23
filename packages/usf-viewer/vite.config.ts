// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const nodeBuiltins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

// Vite replaces a Node builtin with an empty module in browser builds and only
// warns, which would ship a viewer that fails at runtime. Fail the build instead.
function rejectNodeBuiltins(): Plugin {
  return {
    name: 'obelisk:reject-node-builtins',
    enforce: 'pre',
    resolveId(source, importer, options) {
      // Server-side test renders run in Node, where builtins are real.
      if (options?.ssr) return null;
      if (nodeBuiltins.has(source) || source.startsWith('node:')) {
        this.error(`${importer ?? 'entry'} imports the Node builtin "${source}"; the viewer runs in the browser`);
      }
      return null;
    },
  };
}

// `base: './'` keeps every asset URL relative, so the same dist/ works from
// `obelisk trace view`, from an exported static directory and from any static
// host path. The USF codec is bundled from source through the zero-`node:*`
// browser entry.
export default defineConfig({
  base: './',
  plugins: [rejectNodeBuiltins(), react()],
  resolve: {
    alias: {
      '@obelisk/core/usf-interop': fileURLToPath(new URL('../core/src/usf-interop.ts', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
    // Published inside @obelisk-apps/cli, which ships what is bundled here.
    license: { fileName: 'THIRD_PARTY_LICENSES.md' },
  },
});
