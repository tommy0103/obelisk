// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { repoRoot } from './cli-test-helpers.mjs';
import { isolateEnv } from './isolated-env.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const coreSrc = join(repoRoot, 'packages', 'core', 'src');

// Core reads these but none locates a store: it forwards them to the query worker.
const NON_STORE_KEYS = new Set(['TEMP', 'TMP', 'TMPDIR', 'TZ']);

// Every variable core reads, found in the source so a new one is covered too.
function envKeysReadByCore() {
  const keys = new Set();
  for (const name of readdirSync(coreSrc, { recursive: true })) {
    if (!name.endsWith('.ts')) continue;
    for (const match of readFileSync(join(coreSrc, name), 'utf8').matchAll(/\benv(?:\.|\[['"])([A-Z][A-Z0-9_]+)/g)) {
      keys.add(match[1]);
    }
  }
  return [...keys];
}

function storePaths(env) {
  const url = name => JSON.stringify(pathToFileURL(join(coreSrc, name)).href);
  const run = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', '--experimental-strip-types', '--input-type=module', '-e', `
      import { createBuiltinProviderRegistry } from ${url('providers/builtins.ts')};
      import { resolveObeliskPaths } from ${url('paths.ts')};
      const { settingsPath, dbPath } = resolveObeliskPaths();
      const paths = { settingsPath, dbPath };
      for (const provider of createBuiltinProviderRegistry().list()) {
        const root = provider.descriptor.defaultRoot;
        paths[provider.name] = root;
        provider.watchTargets(root).forEach((target, i) => { paths[provider.name + ' watch ' + i] = target.path; });
      }
      console.log(JSON.stringify(paths));
    `], { cwd: repoRoot, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('no store resolves outside the test home, whatever the developer environment sets', () => {
  const home = makeTempDir('obelisk-isolated-home-');
  const real = makeTempDir('obelisk-developer-home-');
  const keys = envKeysReadByCore();
  assert.ok(keys.includes('LOCALAPPDATA') && keys.includes('HERMES_HOME'), `scan found: ${keys}`);
  const developerEnv = { ...process.env, HOME: real, USERPROFILE: real };
  for (const key of keys) developerEnv[key] = key === 'OBELISK_USE_XDG' ? '1' : join(real, key);

  const env = isolateEnv(developerEnv, home);
  // By name first: core reads some variables only on Windows, where CI does not run this file.
  const inherited = keys.filter(key => !NON_STORE_KEYS.has(key)
    && env[key] !== undefined && env[key] !== home && !env[key].startsWith(home + sep));
  assert.deepEqual(inherited, [], 'add these to tests/isolated-env.mjs, or to NON_STORE_KEYS if they locate no store');

  const paths = storePaths(env);

  assert.ok(Object.keys(paths).length > 15, 'every built-in provider was checked');
  const outside = Object.entries(paths).filter(([, path]) => !path.startsWith(home + sep));
  assert.deepEqual(outside, [], 'add the variable that located these to tests/isolated-env.mjs');
});

test('npm test starts every test file in an empty temporary home', () => {
  const { scripts } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.match(scripts.test, /--import \.\/tests\/setup-env\.mjs .*--test /);

  const dir = makeTempDir('obelisk-setup-env-');
  const real = join(dir, 'developer');
  const probe = join(dir, 'probe.test.mjs');
  const report = join(dir, 'homes.json');
  // A worker started from a file runs --import modules; an eval worker does not.
  writeFileSync(join(dir, 'worker.mjs'), `
    import { parentPort } from 'node:worker_threads';
    parentPort.postMessage(process.env.HOME);
  `);
  writeFileSync(probe, `
    import { homedir } from 'node:os';
    import { writeFileSync } from 'node:fs';
    import { Worker } from 'node:worker_threads';
    const testFile = homedir();
    process.env.HOME = process.env.USERPROFILE = 'chosen-by-the-test';
    const worker = new Worker(new URL('./worker.mjs', import.meta.url));
    worker.once('message', inWorker => writeFileSync(${JSON.stringify(report)}, JSON.stringify({ testFile, inWorker })));
  `);
  const env = { ...process.env, HOME: real, USERPROFILE: real };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [
    '--import', pathToFileURL(join(repoRoot, 'tests', 'setup-env.mjs')).href, '--test', probe,
  ], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);

  const homes = JSON.parse(readFileSync(report, 'utf8'));
  assert.match(homes.testFile, /obelisk-test-home-/);
  assert.equal(homes.inWorker, 'chosen-by-the-test');
});
