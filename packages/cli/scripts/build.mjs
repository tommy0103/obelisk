import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(cliRoot, '../..');
const outDir = resolve(cliRoot, 'dist');
const tsc = resolve(repoRoot, 'node_modules/typescript/bin/tsc');

rmSync(outDir, { recursive: true, force: true });
execFileSync(process.execPath, [tsc, '-p', resolve(cliRoot, 'tsconfig.build.json')], {
  cwd: repoRoot,
  stdio: 'inherit',
});

const schemaTarget = resolve(outDir, 'core/src/schema.sql');
mkdirSync(dirname(schemaTarget), { recursive: true });
copyFileSync(resolve(repoRoot, 'packages/core/src/schema.sql'), schemaTarget);

// Vendor QuickJS-NG WASM + glue + MIT licenses so `obelisk serve` executes remote
// `--query` and `--attune` scripts in a 32 MiB WASM sandbox with zero runtime npm deps.
{
  const nm = resolve(repoRoot, 'node_modules');
  const quickJsDir = resolve(outDir, 'quickjs');
  const ffiTypesOut = resolve(quickJsDir, 'quickjs-ffi-types');
  const qjsCoreOut = resolve(quickJsDir, 'quickjs-emscripten-core');
  const qjsWasmOut = resolve(quickJsDir, 'quickjs-ng-wasmfile-release-sync');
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
    writeFileSync(
      resolve(qjsCoreOut, entry),
      raw.replaceAll('@jitl/quickjs-ffi-types', '../quickjs-ffi-types/index.mjs'),
    );
  }
  const qjsWasmSrc = resolve(nm, '@jitl/quickjs-ng-wasmfile-release-sync/dist');
  for (const entry of ['index.mjs', 'ffi.mjs', 'emscripten-module.mjs']) {
    const raw = readFileSync(resolve(qjsWasmSrc, entry), 'utf8');
    writeFileSync(
      resolve(qjsWasmOut, entry),
      raw.replaceAll(
        '@jitl/quickjs-ng-wasmfile-release-sync/emscripten-module',
        './emscripten-module.mjs',
      ),
    );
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
    resolve(quickJsDir, 'THIRD_PARTY_LICENSES.md'),
    `# Third-Party Licenses (QuickJS-NG WASM Sandbox)\n\n`
      + `## quickjs-emscripten-core\n\n${coreLicense}\n\n`
      + `## @jitl/quickjs-ng-wasmfile-release-sync (QuickJS-NG)\n\n${wasmLicense}\n`,
  );
}

// The viewer `obelisk trace view` serves: bundled here, so the CLI needs no runtime dependency for it.
const viewerRoot = resolve(repoRoot, 'packages/usf-viewer');
execFileSync(process.execPath, [resolve(repoRoot, 'node_modules/vite/bin/vite.js'), 'build', '--logLevel', 'warn'], {
  cwd: viewerRoot,
  stdio: 'inherit',
});
cpSync(resolve(viewerRoot, 'dist'), resolve(outDir, 'viewer'), { recursive: true });

// tsc emits 0644; restore the bin shebang's executable bit so npm-linked installs keep working.
chmodSync(resolve(outDir, 'cli/src/obelisk.js'), 0o755);
