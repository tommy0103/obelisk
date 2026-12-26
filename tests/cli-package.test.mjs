// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { repoRoot, runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const cliPackage = JSON.parse(readFileSync(join(repoRoot, 'packages', 'cli', 'package.json'), 'utf8'));

test('the packaged obelisk command preserves the runtime query envelope', () => {
  const home = makeTempDir('obelisk-cli-package-');
  const query = join(home, 'query.mjs');
  writeFileSync(query, 'return { answer: 42 };');

  const result = runCli(['--query', query], { home });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, '{\n  "answer": 42\n}\n');
});

test('obelisk --version reports the installed CLI package version', () => {
  const result = runCli(['--version']);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout, `${cliPackage.version}\n`);
  assert.equal(result.stderr, '');
});

test('CLI test process suppresses only Node ExperimentalWarning output', () => {
  const home = makeTempDir('obelisk-cli-warning-');
  const preload = join(home, 'warnings.cjs');
  writeFileSync(preload, `
    process.emitWarning('simulated SQLite warning', 'ExperimentalWarning');
    process.emitWarning('ordinary warning stays visible', 'ObeliskTestWarning');
  `);

  const result = runCli(['--version'], {
    home,
    env: { NODE_OPTIONS: `--require=${preload}` },
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(result.stderr, /simulated SQLite warning/);
  assert.match(result.stderr, /ordinary warning stays visible/);
});

test('obelisk install delegates official skill installation to the skills CLI', () => {
  const home = makeTempDir('obelisk-cli-install-');
  const fakeBin = join(home, 'bin');
  const capture = join(home, 'args.json');
  const captureScript = join(home, 'capture.mjs');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(captureScript, `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.OBELISK_TEST_CAPTURE, JSON.stringify(process.argv.slice(2)));\n`);

  if (process.platform === 'win32') {
    writeFileSync(
      join(fakeBin, 'npx.cmd'),
      `@echo off\r\n"${process.execPath}" "${captureScript}" %*\r\n`,
    );
  } else {
    const fakeNpx = join(fakeBin, 'npx');
    writeFileSync(fakeNpx, `#!/bin/sh\nexec "${process.execPath}" "${captureScript}" "$@"\n`);
    chmodSync(fakeNpx, 0o755);
  }

  const result = runCli(['install', '--global', '--agent', 'codex'], {
    home,
    env: {
      PATH: `${fakeBin}${delimiter}${process.env.PATH || ''}`,
      OBELISK_TEST_CAPTURE: capture,
    },
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')), [
    '--yes',
    'skills',
    'add',
    'tommy0103/obelisk-skill',
    '--global',
    '--agent',
    'codex',
  ]);
});

test('npm pack installs one platform-neutral CLI with its schema resource', () => {
  const root = makeTempDir('obelisk-cli-pack-');
  const packDir = join(root, 'pack');
  const prefix = join(root, 'prefix');
  const npmCache = join(root, 'npm-cache');
  const npmEnv = { ...process.env, npm_config_cache: npmCache };
  mkdirSync(packDir, { recursive: true });

  const packed = JSON.parse(execFileSync(
    npmCommand,
    [
      'pack',
      '--workspace',
      '@obelisk-apps/cli',
      '--pack-destination',
      packDir,
      '--json',
      '--ignore-scripts',
    ],
    {
      cwd: repoRoot,
      env: npmEnv,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ));
  const metadata = packed[0];
  const paths = metadata.files.map(file => file.path);
  assert.ok(paths.includes('dist/cli/src/obelisk.js'));
  assert.ok(paths.includes('dist/core/src/serve-writer-worker.js'));
  assert.ok(paths.includes('dist/core/src/query-worker.js'));
  assert.ok(paths.includes('dist/core/src/schema.sql'));
  assert.ok(paths.includes('dist/viewer/index.html'));
  assert.ok(paths.includes('dist/viewer/THIRD_PARTY_LICENSES.md'));
  assert.ok(paths.includes('dist/core/src/providers/codexhost-antigravity.js'));
  assert.equal(paths.some(path => path.endsWith('.ts')), false);

  const tarball = join(packDir, metadata.filename);
  execFileSync(
    npmCommand,
    ['install', '--global', '--prefix', prefix, tarball, '--ignore-scripts', '--omit=optional'],
    {
      cwd: repoRoot,
      env: npmEnv,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      stdio: 'pipe',
    },
  );

  const installedBin = process.platform === 'win32'
    ? join(prefix, 'obelisk.cmd')
    : join(prefix, 'bin', 'obelisk');
  const result = spawnSync(installedBin, ['--version'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), cliPackage.version);

  const serveHelp = spawnSync(installedBin, ['serve', '--help'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.equal(serveHelp.status, 0, serveHelp.stderr || serveHelp.stdout);
  assert.match(serveHelp.stdout, /obelisk serve/);

  const remoteHelp = spawnSync(installedBin, ['remote', '--help'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.equal(remoteHelp.status, 0, remoteHelp.stderr || remoteHelp.stdout);
  assert.match(remoteHelp.stdout, /obelisk remote/);

  // The installed package has the viewer it serves, with nothing else installed.
  const site = join(root, 'site');
  const exported = spawnSync(installedBin, ['trace', 'view', '--export-static', site, '--no-preload'], {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.equal(exported.status, 0, exported.stderr || exported.stdout);
  assert.match(readFileSync(join(site, 'index.html'), 'utf8'), /<div id="root">/);

  // Exercise the installed command, not the source adapter, against a real
  // redacted sidecar layout. Keep every source root away from the user's data.
  const home = join(root, 'home');
  const hostRoot = join(home, '.codexhost');
  const mappingDir = join(hostRoot, 'mapping-store', 'threads');
  const historyDir = join(hostRoot, 'antigravity-history');
  mkdirSync(mappingDir, { recursive: true });
  mkdirSync(historyDir, { recursive: true });
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
  const fixtureDir = join(repoRoot, 'tests', 'fixtures', 'codexhost-antigravity');
  const mapping = JSON.parse(readFileSync(join(fixtureDir, 'mapping-v1.json'), 'utf8'));
  const history = JSON.parse(readFileSync(join(fixtureDir, 'history-v1.json'), 'utf8'));
  mapping.cwd = home;
  history.turns[0].items[0].item.cwd = home;
  writeFileSync(join(mappingDir, `${mapping.hostThreadId}.json`), JSON.stringify(mapping));
  writeFileSync(join(historyDir, `${mapping.hostThreadId}.json`), JSON.stringify(history));
  const query = join(home, 'antigravity-package-query.mjs');
  writeFileSync(query, `
    const rows = sessions({source:'codexhost-antigravity',limit:2});
    const hits = rows.length === 1 ? search('redacted',{sessionId:rows[0].id,limit:4}) : [];
    const assistant = hits.find(hit => hit.message.role === 'assistant');
    return {sessions:rows.map(({source,project_path,message_count}) => ({source,project_path,message_count})),
      hits:hits.map(hit => hit.message.text),
      raw:assistant ? raw(assistant.message.uuid,{limit:1000}) : null};
  `);
  const indexed = spawnSync(installedBin, ['--query', query], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config'),
      CODEX_HOME: join(home, '.codex'), CODEXHOST_DATA_DIR: hostRoot, DSH_HOME: join(home, '.dsh'), HERMES_HOME: join(home, '.hermes'),
    },
  });
  assert.equal(indexed.status, 0, indexed.stderr || indexed.stdout);
  const evidence = JSON.parse(indexed.stdout);
  assert.deepEqual(evidence.sessions, [{source:'codexhost-antigravity',project_path:home,message_count:4}]);
  assert.deepEqual(evidence.hits.toSorted(), ['redacted assistant response', 'redacted user request']);
  assert.equal(JSON.parse(evidence.raw.text).item.text, 'redacted assistant response');
  assert.equal(evidence.raw.hasMore, false);
});
