// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';

import { cliEntry, repoRoot } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const rollout = join(repoRoot, 'tests/fixtures/codex/real-rollout-structural-sanitized-prefix.jsonl');
const dsh = join(repoRoot, 'tests/fixtures/deepseek/sessions/--dsh-v3--');
const session = join(dsh, 'v3-basic/session.v3.jsonl.zstd');
const upgrade = /Zstd.*Node\.js 22\.15\.0/i;

// Omit the exports before ESM linking, as on Node 22.13–22.14. Assigning
// undefined to existing exports would still let a static named import link.
function cliWithout(home, ...missing) {
  const preload = join(home, 'zlib.mjs');
  writeFileSync(preload, `
    import { mock } from 'node:test';
    import * as zlib from 'node:zlib';
    const namedExports = { ...zlib };
    for (const key of ${JSON.stringify(missing)}) delete namedExports[key];
    mock.module('node:zlib', { namedExports });
  `);
  return (...args) => spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', '--experimental-test-module-mocks',
    '--import', pathToFileURL(preload).href, cliEntry, ...args,
  ], {
    env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, TMPDIR: home, TEMP: home, TMP: home },
    encoding: 'utf8',
  });
}

test('the built CLI starts and converts plain transcripts without Zstd exports', () => {
  const home = makeTempDir('obelisk-cli-no-zstd-');
  const run = cliWithout(home, 'createZstdDecompress', 'zstdDecompressSync');
  const version = run('--version');
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  const plain = run('trace', 'convert', rollout, '--to', 'usf');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).session.id, 'codex:p-0002');
  assert.equal(plain.stderr, '');
});

test('an unrelated compressed sibling does not hide a plain DeepSeek child', () => {
  const home = makeTempDir('obelisk-cli-zstd-siblings-');
  copyFileSync(session, join(home, 'archive.jsonl.zstd'));
  for (const name of ['parent', 'child']) {
    copyFileSync(join(dsh, `v3-seeded-${name}/session.v3.jsonl`), join(home, `${name}.jsonl`));
  }
  const run = cliWithout(home, 'createZstdDecompress', 'zstdDecompressSync');
  const result = run('trace', 'convert', join(home, 'parent.jsonl'), '--to', 'usf');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /child answer/);
  assert.equal(result.stderr, '');
});

test('raw lookup checks the project scope before reporting a same-ID archive as unavailable', async (t) => {
  if (typeof zlib.zstdCompressSync !== 'function') return t.skip('fixture requires Zstd compression');
  const rootDir = makeTempDir('obelisk-zstd-scopes-');
  const child = 'v3-seeded-child';
  const plain = readFileSync(join(dsh, child, 'session.v3.jsonl'), 'utf8');
  for (const dir of ['a', 'b']) mkdirSync(join(rootDir, dir, child), { recursive: true });
  writeFileSync(join(rootDir, 'a', child, 'session.v3.jsonl.zstd'),
    zlib.zstdCompressSync(plain.replace('/dsh-fixtures', '/other-project')));
  writeFileSync(join(rootDir, 'b', child, 'session.v3.jsonl'), plain);

  t.mock.module('node:zlib', { namedExports: {} });
  const { createDeepseekProvider } = await import('../packages/cli/dist/core/src/providers/deepseek.js');
  const { deepseekProjectScope } = await import('../packages/cli/dist/core/src/providers/deepseek-identity.js');
  const provider = createDeepseekProvider({ rootDir });
  const raw = (cwd) => {
    const agentId = `deepseek:${child}:${deepseekProjectScope(cwd)}`;
    return provider.raw({ source: 'deepseek', agentId, session: null, messageUuid: `${agentId}:t2:s1:text` });
  };
  assert.equal(raw('/dsh-fixtures').messageText, 'child answer');
  assert.throws(() => raw('/other-project'), upgrade);
});

test('compressed trace reads report the Node upgrade instead of a format or corruption error', () => {
  const home = makeTempDir('obelisk-cli-zstd-archives-');
  const run = cliWithout(home, 'createZstdDecompress', 'zstdDecompressSync');
  const files = [session];
  if (typeof zlib.zstdCompressSync === 'function') {
    const archive = join(home, 'rollout.jsonl.zst');
    writeFileSync(archive, zlib.zstdCompressSync(readFileSync(rollout)));
    files.push(archive);
  }
  for (const file of files) {
    const result = run('trace', 'convert', file, '--to', 'usf');
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, upgrade);
    assert.doesNotMatch(result.stderr, /corrupt|failed validation|unsupported|not a recognized/i);
  }
});

test('rebuild and indexed export preserve the cause of an incomplete DeepSeek inventory', (t) => {
  const db = new DatabaseSync(':memory:');
  const { fts5 } = db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS fts5").get();
  db.close();
  if (!fts5 || !zlib.zstdDecompressSync) return t.skip('seeding the index requires FTS5 and Zstd');

  const home = makeTempDir('obelisk-cli-zstd-inventory-');
  const dir = join(home, '.dsh', 'sessions', '--dsh-v3--', 'v3-basic');
  mkdirSync(dir, { recursive: true });
  copyFileSync(session, join(dir, 'session.v3.jsonl.zstd'));
  const seed = cliWithout(home)('--build');
  assert.equal(seed.status, 0, seed.stderr || seed.stdout);
  const run = cliWithout(home, 'createZstdDecompress', 'zstdDecompressSync');
  const result = run('--build');
  assert.equal(result.status, 1);
  const { error } = JSON.parse(result.stdout);
  assert.match(error, /incomplete_snapshot.*deepseek/);
  assert.match(error, upgrade);
  const exported = run('trace', 'export', '--source', 'deepseek');
  assert.equal(exported.status, 1);
  assert.equal(exported.stdout, '');
  assert.match(exported.stderr, upgrade);
});

test('the CLI can read multi-frame archives with only the synchronous Zstd API', (t) => {
  if (typeof zlib.zstdDecompressSync !== 'function') return t.skip('no synchronous Zstd API');
  const home = makeTempDir('obelisk-cli-zstd-sync-');
  const run = cliWithout(home, 'createZstdDecompress');
  const result = run('trace', 'convert', session, '--to', 'usf');
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).session.id, /^deepseek:v3-basic:/);
});
