// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(coreRoot, '../..');
const outDir = resolve(coreRoot, 'dist');
const stagingDir = resolve(coreRoot, '.build-tmp');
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
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
