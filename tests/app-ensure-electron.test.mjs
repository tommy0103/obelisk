// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ensureElectronBinary } from '../app/scripts/ensure-electron.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const ensureScript = path.join(repoRoot, 'app', 'scripts', 'ensure-electron.mjs');
const appPackageJsonPath = path.join(repoRoot, 'app', 'package.json');

function createMockElectronPackage({ installerBody } = {}) {
  const dir = makeTempDir('obelisk-ensure-electron-');
  const markerFile = path.join(dir, 'runs.log');
  const defaultBody = `
const fs = require('node:fs');
const path = require('node:path');
fs.appendFileSync(${JSON.stringify(markerFile)}, 'run\\n');
fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'dist', 'electron-mock'), 'bin');
fs.writeFileSync(path.join(__dirname, 'path.txt'), 'electron-mock');
`;
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'electron', version: '43.2.0' }));
  writeFileSync(path.join(dir, 'install.js'), installerBody ?? defaultBody);
  return { dir, markerFile };
}

test('ensureElectronBinary triggers install.js when path.txt is missing and is idempotent on steady-state re-runs', () => {
  const { dir, markerFile } = createMockElectronPackage();

  const first = ensureElectronBinary({ electronDir: dir, env: {} });
  assert.equal(first.action, 'installed');
  assert.equal(first.executablePath, path.join(dir, 'dist', 'electron-mock'));
  assert.equal(readFileSync(markerFile, 'utf8'), 'run\n');

  const second = ensureElectronBinary({ electronDir: dir, env: {} });
  assert.equal(second.action, 'present');
  assert.equal(second.executablePath, path.join(dir, 'dist', 'electron-mock'));
  assert.equal(readFileSync(markerFile, 'utf8'), 'run\n');
});

test('ensureElectronBinary self-heals empty path.txt or missing binary under dist/', () => {
  const { dir, markerFile } = createMockElectronPackage();
  writeFileSync(path.join(dir, 'path.txt'), '   \n');

  const afterEmpty = ensureElectronBinary({ electronDir: dir, env: {} });
  assert.equal(afterEmpty.action, 'installed');
  assert.equal(readFileSync(markerFile, 'utf8'), 'run\n');

  // Simulate an interrupted extraction where path.txt exists but its target binary is missing.
  rmSync(path.join(dir, 'dist', 'electron-mock'));
  const afterMissingBinary = ensureElectronBinary({ electronDir: dir, env: {} });
  assert.equal(afterMissingBinary.action, 'installed');
  assert.equal(readFileSync(markerFile, 'utf8'), 'run\nrun\n');
});

test('ensureElectronBinary honors ELECTRON_SKIP_BINARY_DOWNLOAD=1 and ELECTRON_EXEC_PATH without running install.js', () => {
  const { dir } = createMockElectronPackage({
    installerBody: 'process.exit(99);\n',
  });

  const skippedOne = ensureElectronBinary({
    electronDir: dir,
    env: { ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
  });
  assert.deepEqual(skippedOne, { action: 'skipped', reason: 'env_skip' });

  const skippedTrue = ensureElectronBinary({
    electronDir: dir,
    env: { ELECTRON_SKIP_BINARY_DOWNLOAD: 'true' },
  });
  assert.deepEqual(skippedTrue, { action: 'skipped', reason: 'env_skip' });

  const skippedExecPath = ensureElectronBinary({
    electronDir: dir,
    env: { ELECTRON_EXEC_PATH: '/custom/electron' },
  });
  assert.deepEqual(skippedExecPath, { action: 'skipped', reason: 'exec_path_override' });

  // Exercised through the CLI entrypoint used by npm run dev / npm run start.
  execFileSync(process.execPath, [ensureScript], {
    cwd: path.join(repoRoot, 'app'),
    env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
    encoding: 'utf8',
  });
});

test('ensureElectronBinary does not treat ELECTRON_SKIP_BINARY_DOWNLOAD=0 or false as a skip', () => {
  const firstPkg = createMockElectronPackage();
  assert.equal(
    ensureElectronBinary({ electronDir: firstPkg.dir, env: { ELECTRON_SKIP_BINARY_DOWNLOAD: '0' } }).action,
    'installed',
  );

  const secondPkg = createMockElectronPackage();
  assert.equal(
    ensureElectronBinary({ electronDir: secondPkg.dir, env: { ELECTRON_SKIP_BINARY_DOWNLOAD: 'false' } }).action,
    'installed',
  );
});

test('ensureElectronBinary respects ELECTRON_OVERRIDE_DIST_PATH when checking existing binaries', () => {
  const { dir } = createMockElectronPackage({
    installerBody: 'process.exit(99);\n',
  });
  const overrideDist = makeTempDir('obelisk-electron-override-dist-');
  mkdirSync(overrideDist, { recursive: true });
  writeFileSync(path.join(overrideDist, 'electron-override'), 'bin');
  writeFileSync(path.join(dir, 'path.txt'), 'electron-override');

  const result = ensureElectronBinary({
    electronDir: dir,
    env: { ELECTRON_OVERRIDE_DIST_PATH: overrideDist },
  });
  assert.deepEqual(result, {
    action: 'present',
    executablePath: path.join(overrideDist, 'electron-override'),
  });
});

test('ensureElectronBinary fails with actionable errors when install.js fails or leaves path.txt missing', () => {
  const failing = createMockElectronPackage({
    installerBody: 'process.exit(2);\n',
  });
  assert.throws(
    () => ensureElectronBinary({ electronDir: failing.dir, env: {} }),
    /Electron binary install failed \(exit code 2\)/,
  );

  const noop = createMockElectronPackage({
    installerBody: 'process.exit(0);\n',
  });
  assert.throws(
    () => ensureElectronBinary({ electronDir: noop.dir, env: {} }),
    /did not produce path\.txt and its binary/,
  );
});

test('app/package.json wires ensure-electron into dev/start without postinstall and sets minimal name-only allowScripts', () => {
  const pkg = JSON.parse(readFileSync(appPackageJsonPath, 'utf8'));

  assert.match(pkg.scripts.dev, /^node scripts\/ensure-electron\.mjs && electron-vite dev$/);
  assert.match(pkg.scripts.start, /^node scripts\/ensure-electron\.mjs && electron-vite preview$/);
  assert.equal(pkg.scripts.postinstall, undefined);

  assert.deepEqual(pkg.allowScripts, {
    '@parcel/watcher': true,
    'better-sqlite3': true,
    esbuild: true,
  });

  // Name-only keys: no @version suffix after package name (leading @scope/ is allowed).
  for (const [key, value] of Object.entries(pkg.allowScripts)) {
    const withoutScope = key.startsWith('@') ? key.slice(key.indexOf('/') + 1) : key;
    assert.ok(!withoutScope.includes('@'), `allowScripts key "${key}" should be name-only, not version-pinned`);
    assert.equal(value, true);
  }
});
