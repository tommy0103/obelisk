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

// The viewer targets ES2022 browsers (and `obelisk trace view` serves .woff2
// fonts only), so drop KaTeX's legacy .woff/.ttf fallbacks before Vite resolves
// CSS font URLs.
function stripLegacyKatexFonts(): Plugin {
  return {
    name: 'obelisk:katex-woff2-only',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?', 1)[0].replaceAll('\\', '/');
      if (!cleanId.endsWith('/katex/dist/katex.min.css') && !cleanId.endsWith('/katex/dist/katex.css')) {
        return null;
      }
      return {
        code: code.replace(/,\s*url\([^)]+\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g, ''),
        map: null,
      };
    },
  };
}

// `hast-util-from-html-isomorphic` defaults to `template.innerHTML` in browsers,
// which triggers `style-src 'self'` CSP violations on KaTeX's inline `style`
// attributes before React applies them via CSSOM. Route it to its pure-JS
// parse5 entry so the viewer never touches `innerHTML` and logs zero CSP errors.
function pureJsHastFromHtml(): Plugin {
  return {
    name: 'obelisk:pure-js-hast-from-html',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (source !== 'hast-util-from-html-isomorphic') return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const normalized = resolved.id.replaceAll('\\', '/');
      if (!normalized.endsWith('/hast-util-from-html-isomorphic/lib/browser.js')) return null;
      return `${normalized.slice(0, -'lib/browser.js'.length)}index.js`;
    },
  };
}

// `base: './'` keeps every asset URL relative, so the same dist/ works from
// `obelisk trace view`, from an exported static directory and from any static
// host path. The USF codec is bundled from source through the zero-`node:*`
// browser entry.
export default defineConfig({
  base: './',
  plugins: [rejectNodeBuiltins(), stripLegacyKatexFonts(), pureJsHastFromHtml(), react()],
  resolve: {
    alias: {
      '@obelisk/core/usf-interop': fileURLToPath(new URL('../core/src/usf-interop.ts', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
    // `obelisk trace view` serves `default-src 'self'` (blocking `data:` fonts),
    // so never inline small .woff2 files like KaTeX_Size3-Regular.woff2 (< 4 kB).
    assetsInlineLimit: (filePath) => (filePath.endsWith('.woff2') ? false : undefined),
    // Published inside @obelisk-apps/cli, which ships what is bundled here.
    license: { fileName: 'THIRD_PARTY_LICENSES.md' },
  },
});
