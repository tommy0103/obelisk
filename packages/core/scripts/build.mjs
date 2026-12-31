// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(coreRoot, '../..');
// The build deletes `dist` before refilling it, so it must not target a `dist`
// that someone is reading. The package build test runs beside test files that
// import this package, and builds under a directory of its own instead.
const buildRoot = resolve(process.env.OBELISK_CORE_BUILD_ROOT || coreRoot);
const outDir = resolve(buildRoot, 'dist');
const stagingDir = resolve(buildRoot, '.build-tmp');
const tsc = resolve(repoRoot, 'node_modules/typescript/bin/tsc');

function rewriteAdaptiveWatcherImports(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (fullPath === resolve(outDir, '_adaptive-watcher')) continue;
      rewriteAdaptiveWatcherImports(fullPath);
      continue;
    }
    if (!entry.name.endsWith('.js') && !entry.name.endsWith('.d.ts')) continue;
    const relDirPosix = relative(outDir, dirname(fullPath)).split(sep).join('/') || '.';
    const source = readFileSync(fullPath, 'utf8');
    const rewritten = source.replace(
      /(['"])(?:\.\.\/)+adaptive-watcher\/src\/([^'"]+)\1/g,
      (_match, quote, targetSubpath) => {
        const jsSubpath = targetSubpath.replace(/\.ts$/, '.js');
        const vendoredPosix = posix.join('_adaptive-watcher', jsSubpath);
        const rel = posix.relative(relDirPosix, vendoredPosix);
        const normalized = rel.startsWith('.') ? rel : `./${rel}`;
        return `${quote}${normalized}${quote}`;
      },
    );
    if (rewritten !== source) {
      writeFileSync(fullPath, rewritten);
    }
  }
}

function vendorQuickJsWasm(targetDir) {
  const nm = resolve(repoRoot, 'node_modules');
  const ffiTypesOut = resolve(targetDir, 'quickjs-ffi-types');
  const qjsCoreOut = resolve(targetDir, 'quickjs-emscripten-core');
  const qjsWasmOut = resolve(targetDir, 'quickjs-ng-wasmfile-release-sync');
  mkdirSync(ffiTypesOut, { recursive: true });
  mkdirSync(qjsCoreOut, { recursive: true });
  mkdirSync(qjsWasmOut, { recursive: true });

  copyFileSync(
    resolve(nm, '@jitl/quickjs-ffi-types/dist/index.mjs'),
    resolve(ffiTypesOut, 'index.mjs'),
  );

  const qjsCoreSrc = resolve(nm, 'quickjs-emscripten-core/dist');
  for (const entry of readdirSync(qjsCoreSrc)) {
    if (!entry.endsWith('.mjs')) continue;
    const raw = readFileSync(resolve(qjsCoreSrc, entry), 'utf8');
    const rewritten = raw.replaceAll(
      '@jitl/quickjs-ffi-types',
      '../quickjs-ffi-types/index.mjs',
    );
    writeFileSync(resolve(qjsCoreOut, entry), rewritten);
  }

  const qjsWasmSrc = resolve(nm, '@jitl/quickjs-ng-wasmfile-release-sync/dist');
  for (const entry of ['index.mjs', 'ffi.mjs', 'emscripten-module.mjs']) {
    const raw = readFileSync(resolve(qjsWasmSrc, entry), 'utf8');
    const rewritten = raw.replaceAll(
      '@jitl/quickjs-ng-wasmfile-release-sync/emscripten-module',
      './emscripten-module.mjs',
    );
    writeFileSync(resolve(qjsWasmOut, entry), rewritten);
  }
  copyFileSync(
    resolve(qjsWasmSrc, 'emscripten-module.wasm'),
    resolve(qjsWasmOut, 'emscripten-module.wasm'),
  );

  const coreLicense = readFileSync(resolve(nm, 'quickjs-emscripten-core/LICENSE'), 'utf8').trim();
  const wasmLicense = readFileSync(
    resolve(nm, '@jitl/quickjs-ng-wasmfile-release-sync/LICENSE'),
    'utf8',
  ).trim();
  writeFileSync(
    resolve(targetDir, 'THIRD_PARTY_LICENSES.md'),
    `# Third-Party Licenses (QuickJS-NG WASM Sandbox)\n\n`
      + `## quickjs-emscripten-core\n\n${coreLicense}\n\n`
      + `## @jitl/quickjs-ng-wasmfile-release-sync (QuickJS-NG)\n\n${wasmLicense}\n`,
  );
}

rmSync(outDir, { recursive: true, force: true });
rmSync(stagingDir, { recursive: true, force: true });
try {
  execFileSync(
    process.execPath,
    [tsc, '-p', resolve(coreRoot, 'tsconfig.build.json'), '--outDir', stagingDir],
    { cwd: repoRoot, stdio: 'inherit' },
  );
  cpSync(resolve(stagingDir, 'core/src'), outDir, { recursive: true });
  cpSync(
    resolve(stagingDir, 'adaptive-watcher/src'),
    resolve(outDir, '_adaptive-watcher'),
    { recursive: true },
  );
  copyFileSync(resolve(coreRoot, 'src/schema.sql'), resolve(outDir, 'schema.sql'));
  rewriteAdaptiveWatcherImports(outDir);
  vendorQuickJsWasm(resolve(outDir, '_quickjs'));
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
