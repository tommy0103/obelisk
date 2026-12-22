// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// A committed unit refreshes its session project path inside its own
// transaction; a later unit's busy BEGIN must not lose that path or force the
// retry to re-parse the committed unit. OBELISK_HOME must be set before the
// first core module import because the db path is derived at module load.

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeTempDir } from './temp-dirs.mjs';

const home = makeTempDir('obelisk-core-project-path-busy-');
const obeliskHome = join(home, '.obelisk');
process.env.OBELISK_HOME = obeliskHome;
process.env.HOME = home;
process.env.USERPROFILE = home;

const dbPath = join(obeliskHome, 'obelisk.sqlite');
const dbUrl = new URL('../packages/core/src/db.ts', import.meta.url).href;

const busyGate = { afterAlphaParsed: false, alphaParsed: false };
const originalDb = await import(dbUrl);
const dbMock = mock.module(dbUrl, {
  namedExports: {
    ...originalDb,
    openDb() {
      const db = originalDb.openDb();
      const exec = db.exec.bind(db);
      db.exec = (sql) => {
        if (sql === 'BEGIN IMMEDIATE' && busyGate.afterAlphaParsed && busyGate.alphaParsed) {
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        }
        return exec(sql);
      };
      return db;
    },
  },
});

const { buildIndex } = await import('../packages/core/src/indexer.ts');
const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');

test('a busy BEGIN in the second unit keeps the first unit project path and retry parses only the second', () => {
  const cwdA = join(home, 'project-a');
  const cwdB = join(home, 'project-b');
  const units = [
    { key: '/sources/a.jsonl', sessionId: 'alpha:a', cwd: cwdA, cursor: 'cursor-a' },
    { key: '/sources/b.jsonl', sessionId: 'alpha:b', cwd: cwdB, cursor: 'cursor-b' },
  ];
  const parseCalls = [];
  const provider = {
    name: 'alpha',
    descriptor: { id: 'alpha', name: 'Alpha', vendor: 'Test', defaultRoot: '/sources', color: '#123456' },
    watchTargets: () => [],
    raw: () => null,
    discover(ctx) {
      return units
        .filter(unit => ctx.lastCursor(unit.key) !== unit.cursor)
        .filter(unit => ctx.changedPaths === undefined || ctx.changedPaths.includes(unit.key))
        .map(unit => ({ key: unit.key, sessionId: unit.sessionId }));
    },
    *parse(unit) {
      const source = units.find(candidate => candidate.key === unit.key);
      parseCalls.push(unit.sessionId);
      yield {
        kind: 'session',
        id: unit.sessionId,
        title: unit.sessionId,
        project: null,
        started_at: null,
        ended_at: null,
        git_branch: null,
        version: null,
        message_count: 1,
        countMode: 'total',
        jsonl_path: unit.key,
        source: 'alpha',
      };
      yield {
        kind: 'message',
        uuid: `msg-${unit.sessionId}`,
        session_id: unit.sessionId,
        type: 'user',
        parent_uuid: null,
        timestamp: '2026-06-10T10:00:00.000Z',
        role: 'user',
        text: 'hello',
        content_type: 'text',
        is_meta: 0,
        visibility: 'visible',
        model: null,
        is_sidechain: 0,
        agent_id: null,
        input_tokens: null,
        output_tokens: null,
        cwd: source.cwd,
        skill: null,
        source: 'alpha',
      };
      if (unit.sessionId === 'alpha:a') busyGate.alphaParsed = true;
      return source.cursor;
    },
  };
  const options = {
    providerRegistry: createProviderRegistry([provider]),
    changedPaths: ['/sources/a.jsonl', '/sources/b.jsonl'],
  };

  // A commits. B's BEGIN is rejected with SQLITE_BUSY and stops the build.
  busyGate.afterAlphaParsed = true;
  const busy = buildIndex(options);
  assert.equal(busy.skip, true);
  assert.equal(busy.reason, 'database_busy');
  assert.equal(busy.complete, false);
  assert.deepEqual(parseCalls, ['alpha:a']);

  // Read A's path and cursor before any retry, so the later full backfill
  // cannot mask a missing mid-transaction refresh.
  let db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(
    db.prepare('SELECT project_path FROM sessions WHERE id=?').get('alpha:a').project_path,
    cwdA,
  );
  assert.equal(
    db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get('/sources/a.jsonl').cursor,
    'cursor-a',
  );
  assert.equal(db.prepare('SELECT 1 FROM sessions WHERE id=?').get('alpha:b'), undefined);
  assert.equal(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path=?').get('/sources/b.jsonl'), undefined);
  db.close();

  busyGate.afterAlphaParsed = false;
  busyGate.alphaParsed = false;
  parseCalls.length = 0;
  // Retry replays the same changed-paths list; A is skipped by its cursor,
  // not by path filtering.
  const retry = buildIndex(options);
  assert.equal(retry.skip, false);
  assert.equal(retry.complete, true);
  assert.deepEqual(parseCalls, ['alpha:b']);

  db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(
    db.prepare('SELECT project_path FROM sessions WHERE id=?').get('alpha:a').project_path,
    cwdA,
  );
  assert.equal(
    db.prepare('SELECT project_path FROM sessions WHERE id=?').get('alpha:b').project_path,
    cwdB,
  );
  assert.equal(
    db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get('/sources/b.jsonl').cursor,
    'cursor-b',
  );
  db.close();
});

test.after(() => {
  dbMock.restore();
});
