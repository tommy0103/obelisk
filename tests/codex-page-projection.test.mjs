// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { repoRoot, runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const THREAD = '019e8951-3e7d-7343-a3e3-05bff48a317d';
const NEXT = '019e8951-3e7d-7343-a3e3-05bff48a317e';
const CHILD = '019e8951-3e7d-7343-a3e3-05bff48a317f';
const CHILD_NEXT = '019e8951-3e7d-7343-a3e3-05bff48a3180';
const TIME = '2026-06-10T10:00:00Z';

function encoded(records) {
  return Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + '\n');
}

function header(id, ordinal, base, parent) {
  return {
    timestamp: TIME, ordinal, type: 'session_meta',
    payload: {
      id, session_id: id, timestamp: TIME, history_mode: 'paginated', cwd: '/synthetic', cli_version: 'fixture',
      ...(base && { history_base: base }),
      ...(parent && { thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: parent } } } }),
    },
  };
}

function message(ordinal, text) {
  return { timestamp: TIME, ordinal, type: 'event_msg', payload: { type: 'user_message', message: text } };
}

function page(directory, id, physicalId, records) {
  const path = join(directory, `rollout-2026-06-10T10-00-00-${id}${physicalId === id ? '' : '_' + physicalId}.jsonl.zst`);
  const bytes = zstdCompressSync(encoded(records));
  writeFileSync(path, bytes);
  return { path, bytes };
}

function project(root, id, output) {
  const run = spawnSync(process.execPath, [join(repoRoot, 'scripts/project-codex-pages.mjs'), root, id, output], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('archived Codex pages retain exactly the selected history after repeat rebuilds, including child raw lookup', () => {
  const home = makeTempDir('obelisk-projection-');
  const codex = join(home, '.codex');
  const sessions = join(codex, 'sessions');
  const index = join(home, '.obelisk');
  const output = join(home, 'materialized');
  for (const dir of [sessions, index, output]) mkdirSync(dir, { recursive: true });
  const opts = { home, env: { OBELISK_HOME: index } };

  const first = [header(THREAD, 0), message(1, 'alpha retained 雪')];
  const old = page(sessions, THREAD, THREAD, [...first, message(2, 'discarded tail')]);
  const second = [header(THREAD, 2, { thread_id: THREAD, end_ordinal_exclusive: 2, end_byte_offset: encoded(first).length }),
    message(3, 'beta continued')];
  const current = page(sessions, THREAD, NEXT, second);
  const childFirst = [header(CHILD, 4, { thread_id: NEXT, end_ordinal_exclusive: 4, end_byte_offset: encoded(second).length }, THREAD),
    message(5, 'gamma child')];
  const childOld = page(sessions, CHILD, CHILD, [...childFirst, message(6, 'discarded child tail')]);
  const childCurrent = page(sessions, CHILD, CHILD_NEXT, [
    header(CHILD, 6, { thread_id: CHILD, end_ordinal_exclusive: 6, end_byte_offset: encoded(childFirst).length }, THREAD),
    message(7, 'delta child continued'),
  ]);

  const statePath = join(codex, 'state_5.sqlite');
  const state = new DatabaseSync(statePath);
  state.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
  const saveHead = state.prepare('INSERT INTO threads VALUES(?,?)');
  saveHead.run(THREAD, current.path.slice(0, -4));
  saveHead.run(CHILD, childCurrent.path.slice(0, -4));
  state.close();
  const parent = project(codex, THREAD, output);
  const child = project(codex, CHILD, output);
  assert.deepEqual(readFileSync(parent.projection.path), encoded([...first, ...second]), 'project selected bytes including multibyte offsets');
  assert.deepEqual(readFileSync(child.projection.path), encoded([...childFirst,
    header(CHILD, 6, { thread_id: CHILD, end_ordinal_exclusive: 6, end_byte_offset: encoded(childFirst).length }, THREAD),
    message(7, 'delta child continued'),
  ]), 'fork projection contains its own pages once');

  // Existing manifests can use compressed projections as well as the utility's JSONL.
  const zipped = parent.projection.path + '.zst';
  writeFileSync(zipped, zstdCompressSync(readFileSync(parent.projection.path)));
  const stat = statSync(zipped, { bigint: true });
  parent.projection = { path: zipped, size: String(stat.size), mtimeNs: String(stat.mtimeNs) };
  writeFileSync(join(index, 'codex-page-projection.json'), JSON.stringify({ projections: [parent, child] }));

  const query = join(home, 'projected-query.mjs');
  writeFileSync(query, `
    const all = sql('SELECT uuid,text FROM messages WHERE session_id=? AND visibility=? AND content_type=? ORDER BY timestamp,uuid', 'codex:${THREAD}', 'visible', 'text');
    const match = search('delta', {sessionId: 'codex:${THREAD}'})[0];
    return {texts: all.map(row => row.text), raw: match ? JSON.parse(raw(match.message.uuid).text).payload.message : null};
  `);
  for (let repeat = 0; repeat < 2; repeat++) {
    const run = runCli(['--build'], opts);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    const result = runCli(['--query', query], opts);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), {
      texts: ['alpha retained 雪', 'beta continued', 'gamma child', 'delta child continued'],
      raw: 'delta child continued',
    });
  }

  const change = new DatabaseSync(statePath);
  change.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(old.path, THREAD);
  change.close();
  const stale = runCli(['--build'], opts);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stdout, /Codex has selected a different rollout/);
  const retained = runCli(['--query', query], opts);
  assert.equal(retained.status, 0, retained.stderr + retained.stdout);
  assert.ok(JSON.parse(retained.stdout).texts.includes('beta continued'), 'an ambiguous replacement preserves the last good index');
  for (const archive of [old, current, childOld, childCurrent]) assert.deepEqual(readFileSync(archive.path), archive.bytes);
});

test('a paginated history with a byte cutoff inside a record cannot produce a projection', () => {
  const home = makeTempDir('obelisk-projection-cutoff-');
  const sessions = join(home, 'sessions');
  const output = makeTempDir('obelisk-projection-invalid-output-');
  mkdirSync(sessions);
  const records = [header(THREAD, 0), message(1, 'multibyte 雪')];
  const base = page(sessions, THREAD, THREAD, records);
  const head = page(sessions, THREAD, NEXT, [
    header(THREAD, 2, { thread_id: THREAD, end_ordinal_exclusive: 2, end_byte_offset: encoded(records).length - 1 }),
    message(3, 'never published'),
  ]);
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
  db.prepare('INSERT INTO threads VALUES(?,?)').run(THREAD, head.path);
  db.close();
  const run = spawnSync(process.execPath, [join(repoRoot, 'scripts/project-codex-pages.mjs'), home, THREAD, output], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Invalid ordinal or cut boundary/);
  assert.equal(existsSync(join(output, 'sessions', `rollout-2026-06-10T10-00-00-${THREAD}.jsonl`)), false);
  for (const archive of [base, head]) assert.deepEqual(readFileSync(archive.path), archive.bytes);
});
