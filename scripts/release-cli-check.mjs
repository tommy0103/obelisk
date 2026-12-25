// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(root, 'packages/cli/package.json')));
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
if (process.versions.node.split('.')[0] !== '22') throw new Error('Release verification requires Node 22');
if (manifest.name !== '@obelisk-apps/cli' || lock.packages['packages/cli'].name !== manifest.name || lock.packages['packages/cli'].version !== manifest.version) {
  throw new Error('CLI manifest and lockfile name/version must match');
}
const temp = mkdtempSync(join(tmpdir(), 'obelisk-release-check-'));
const output = process.env.CLI_RELEASE_OUTPUT ? resolve(process.env.CLI_RELEASE_OUTPUT) : join(temp, 'pack');
mkdirSync(output, { recursive: true });
if (readdirSync(output).length) throw new Error('Release output directory must be empty');
const env = { ...process.env, HOME: join(temp, 'home'), USERPROFILE: join(temp, 'home'), npm_config_cache: join(temp, 'cache') };
mkdirSync(env.HOME);
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, env, encoding: 'utf8', ...options });
try {
  run('npm', ['run', 'build:cli'], { stdio: 'inherit' });
  const packed = JSON.parse(run('npm', ['pack', '--workspace', '@obelisk-apps/cli', '--ignore-scripts', '--pack-destination', output, '--json']));
  const files = readdirSync(output);
  if (packed.length !== 1 || files.length !== 1 || files[0] !== packed[0].filename || !files[0].endsWith('.tgz')) throw new Error('Expected exactly one packed tarball');
  const tarball = join(output, files[0]);
  const packedManifest = JSON.parse(run('tar', ['-xOf', tarball, 'package/package.json']));
  if (packedManifest.name !== manifest.name || packedManifest.version !== manifest.version) throw new Error('Packed manifest does not match CLI manifest');
  const prefix = join(temp, 'install');
  run('npm', ['install', '--global', '--prefix', prefix, '--ignore-scripts', '--omit=optional', tarball], { stdio: 'inherit' });
  const version = run(join(prefix, 'bin/obelisk'), ['--version']).trim();
  if (version !== manifest.version) throw new Error(`Installed version ${version} does not match ${manifest.version}`);
  run(join(prefix, 'bin/obelisk'), ['serve', '--help']);
  run(join(prefix, 'bin/obelisk'), ['remote', '--help']);
  const srvHome = join(temp, 'srv-home');
  const cliHome = join(temp, 'cli-home');
  mkdirSync(srvHome, { recursive: true });
  mkdirSync(cliHome, { recursive: true });
  const srvEnv = { ...env, HOME: srvHome, USERPROFILE: srvHome, OBELISK_HOME: join(srvHome, '.obelisk') };
  const cliEnv = { ...env, HOME: cliHome, USERPROFILE: cliHome, OBELISK_HOME: join(cliHome, '.obelisk') };
  try {
    const started = execFileSync(join(prefix, 'bin/obelisk'), ['serve', 'start', '--host', '127.0.0.1', '--port', '0', '--no-local-watch'], { cwd: root, env: srvEnv, encoding: 'utf8' });
    const match = /obelisk remote set (http:\/\/127\.0\.0\.1:\d+) --token (obk_[A-Za-z0-9_-]+)/.exec(started);
    if (!match) throw new Error(`Installed CLI did not emit onboarding token:\n${started}`);
    execFileSync(join(prefix, 'bin/obelisk'), ['remote', 'set', match[1], '--token', match[2]], { cwd: root, env: cliEnv, encoding: 'utf8' });
    const queryFile = join(cliHome, 'q.mjs');
    execFileSync(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(queryFile)}, 'return { count: sessions().length, wasmIsolated: typeof Buffer === "undefined" && typeof process === "undefined", sorted: [2, 1].toSorted() };')`]);
    const out = JSON.parse(execFileSync(join(prefix, 'bin/obelisk'), ['--query', queryFile], { cwd: root, env: cliEnv, encoding: 'utf8' }));
    if (out.count !== 0 || out.wasmIsolated !== true || out.sorted.join(',') !== '1,2') {
      throw new Error(`Unexpected remote WASM query output from packed CLI: ${JSON.stringify(out)}`);
    }
  } finally {
    try { execFileSync(join(prefix, 'bin/obelisk'), ['remote', 'clear'], { cwd: root, env: cliEnv, stdio: 'ignore' }); } catch { /* ignore cleanup error */ }
    try { execFileSync(join(prefix, 'bin/obelisk'), ['serve', 'stop'], { cwd: root, env: srvEnv, stdio: 'ignore' }); } catch { /* ignore cleanup error */ }
  }
  const site = join(temp, 'viewer');
  run(join(prefix, 'bin/obelisk'), ['trace', 'view', '--export-static', site, '--no-preload']);
  if (!readdirSync(site).includes('index.html')) throw new Error('Installed CLI is missing the trace viewer');
  console.log(`Verified ${manifest.name}@${version}: ${tarball}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
