// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { compactDatabase } from '../packages/core/src/compact.ts';
import { installSchema as installCoreSchema } from '../packages/core/src/db.ts';
import { exactStatSync } from '../packages/core/src/providers/exact-stat.ts';
import { createQueryPool } from '../packages/core/src/query-pool.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { createResidentReadDbPool } from '../packages/core/src/query-worker.ts';
import {
  coreSchemaNeedsMigration,
  hasPendingCoreSchemaIndexes,
  migrateCoreSchemaColumns,
  migrateCoreSchemaIndexes,
} from '../packages/core/src/schema-migrations.ts';
import { configureConnection, configureReadConnection } from '../packages/core/src/tx.ts';
import { isBeginBusyFailure } from '../packages/core/src/write-coordinator.ts';
import { runIdleMaintenanceSlice } from '../packages/core/src/index-maintenance.ts';
import { buildIndex as buildAppIndex, runMaintenanceSlice as runAppMaintenanceSlice } from '../app/src/main/indexer.ts';
import { cliEnv, runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function runNodeEval(moduleCode, { home }) {
  return spawnSync(
    process.execPath,
    ['--no-warnings', '--experimental-strip-types', '--input-type=module', '-e', moduleCode],
    {
      encoding: 'utf8',
      env: cliEnv({ home, env: { OBELISK_HOME: join(home, '.obelisk') } }),
    },
  );
}

function hasSqliteStat4Table(db) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat4'")
      .get(),
  );
}

const SCHEMA_SQL = readFileSync(
  new URL('../packages/core/src/schema.sql', import.meta.url),
  'utf8',
);

function buildLegacy0xSchemaSql() {
  // Reconstruct the pre-1.0 index layout: includes redundant idx_messages_session,
  // ascending non-covering idx_messages_ts / idx_messages_time / idx_sessions_project_start,
  // 1-column idx_tr_failure_session, and omits idx_messages_cwd.
  return SCHEMA_SQL
    .replace(
      /CREATE INDEX IF NOT EXISTS idx_messages_ts[\s\S]*?;/,
      'CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);\nCREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(session_id, timestamp);',
    )
    .replace(
      /CREATE INDEX IF NOT EXISTS idx_messages_main_timeline[\s\S]*?;/,
      "CREATE INDEX IF NOT EXISTS idx_messages_main_timeline\n  ON messages(session_id, timestamp, uuid)\n  WHERE agent_id IS NULL AND COALESCE(visibility, 'visible') = 'visible';",
    )
    .replace(
      /CREATE INDEX IF NOT EXISTS idx_messages_time[\s\S]*?;/,
      'CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(timestamp);',
    )
    .replace(
      /CREATE INDEX IF NOT EXISTS idx_sessions_project_start[\s\S]*?;/,
      'CREATE INDEX IF NOT EXISTS idx_sessions_project_start ON sessions(project, started_at);',
    )
    .replace(/CREATE INDEX IF NOT EXISTS idx_messages_cwd[\s\S]*?;\s*/, '')
    .replace(
      /CREATE INDEX IF NOT EXISTS idx_tr_failure_session[\s\S]*?;/,
      "CREATE INDEX IF NOT EXISTS idx_tr_failure_session ON tool_results(session_id)\n  WHERE is_error = 1 OR content LIKE 'Exit code %';",
    )
    .replace(
      /CREATE INDEX IF NOT EXISTS idx_messages_agent[\s\S]*?;/,
      'CREATE INDEX IF NOT EXISTS idx_messages_agent ON messages(agent_id);',
    )
    .replace(/CREATE INDEX IF NOT EXISTS idx_messages_subagent_session[\s\S]*?;\s*/, '');
}

test('schema.sql installs 1.0 descending covering indexes, drops redundant idx_messages_session, and triggers VDBE OP_DeferredSeek + Top-N IdxLE', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);

  const indexNames = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => String(r.name)),
  );
  assert.equal(
    indexNames.has('idx_messages_session'),
    false,
    'redundant idx_messages_session must not exist',
  );
  assert.equal(indexNames.has('idx_messages_cwd'), true, 'idx_messages_cwd must exist');

  // Seed multi-session project data
  const insSession = db.prepare(
    'INSERT INTO sessions (id, project, project_path, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insMsg = db.prepare(
    'INSERT INTO messages (uuid, session_id, timestamp, role, text, is_meta, visibility, cwd) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
  );
  insSession.run('s-old', '-proj-alpha', '/work/alpha', '2026-12-20T01:00:00.000Z', '2026-12-20T02:00:00.000Z', 5);
  insSession.run('s-new', '-proj-alpha', '/work/alpha', '2026-12-25T01:00:00.000Z', '2026-12-25T02:00:00.000Z', 5);
  insSession.run('s-other', '-proj-beta', '/work/beta', '2026-12-26T01:00:00.000Z', '2026-12-26T02:00:00.000Z', 5);

  for (let i = 1; i <= 5; i++) {
    insMsg.run(`old-${i}`, 's-old', `2026-12-20T01:0${i}:00.000Z`, 'user', `old body ${i}`, 'visible', '/work/alpha');
    insMsg.run(`new-${i}`, 's-new', `2026-12-25T01:0${i}:00.000Z`, 'assistant', `new body ${i}`, 'visible', '/work/alpha');
    insMsg.run(`oth-${i}`, 's-other', `2026-12-26T01:0${i}:00.000Z`, 'user', `other body ${i}`, 'visible', '/work/beta');
  }

  // #8a: LIKE project + timestamp range + ORDER BY timestamp DESC LIMIT N
  const sqlLike = `
    SELECT m.uuid, m.session_id, m.role, m.timestamp, substr(m.text, 1, 80) AS preview
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    WHERE s.project LIKE '%alpha%'
      AND m.timestamp >= '2026-12-20T00:00:00.000Z'
    ORDER BY m.timestamp DESC
    LIMIT 3
  `;
  const eqpLike = db.prepare(`EXPLAIN QUERY PLAN ${sqlLike}`).all().map((r) => String(r.detail));
  assert.ok(
    eqpLike.some((d) => d.includes('idx_messages_time')),
    `expected idx_messages_time in EQP: ${eqpLike.join(' | ')}`,
  );
  const vdbeLike = db.prepare(`EXPLAIN ${sqlLike}`).all().map((r) => String(r.opcode));
  assert.ok(vdbeLike.includes('DeferredSeek'), 'expected OP_DeferredSeek on LIKE project join');
  const rowsLike = db.prepare(sqlLike).all();
  assert.deepEqual(
    rowsLike.map((r) => r.uuid),
    ['new-5', 'new-4', 'new-3'],
  );

  // #8b: exact project = ? + timestamp range + ORDER BY timestamp DESC LIMIT N
  const sqlEq = `
    SELECT m.uuid, m.session_id, m.role, m.timestamp, substr(m.text, 1, 80) AS preview
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    WHERE s.project = '-proj-alpha'
      AND m.timestamp >= '2026-12-20T00:00:00.000Z'
    ORDER BY m.timestamp DESC
    LIMIT 3
  `;
  const eqpEq = db.prepare(`EXPLAIN QUERY PLAN ${sqlEq}`).all().map((r) => String(r.detail));
  assert.ok(
    eqpEq.some((d) => d.includes('idx_sessions_project_start')),
    `expected idx_sessions_project_start in EQP: ${eqpEq.join(' | ')}`,
  );
  assert.ok(
    eqpEq.some((d) => d.includes('idx_messages_ts')),
    `expected idx_messages_ts in EQP: ${eqpEq.join(' | ')}`,
  );
  const vdbeEq = db.prepare(`EXPLAIN ${sqlEq}`).all();
  const deferredIdx = vdbeEq.findIndex((r) => r.opcode === 'DeferredSeek');
  const idxLeIdx = vdbeEq.findIndex((r) => r.opcode === 'IdxLE');
  const substrIdx = vdbeEq.findIndex((r) => r.opcode === 'Function' && String(r.p4).includes('substr'));
  assert.ok(deferredIdx >= 0, 'expected OP_DeferredSeek in project equality Top-N plan');
  assert.ok(
    idxLeIdx > 0 && idxLeIdx < substrIdx,
    `expected Top-N IdxLE short-circuit (${idxLeIdx}) before heap text substr (${substrIdx})`,
  );
  const rowsEq = db.prepare(sqlEq).all();
  assert.deepEqual(
    rowsEq.map((r) => r.uuid),
    ['new-5', 'new-4', 'new-3'],
  );

  // Ascending and descending per-session scans both use idx_messages_ts without a temp sort B-tree,
  // and unordered `WHERE session_id = ?` queries preserve pre-1.0 chronological (ASC) row order.
  for (const dir of ['ASC', 'DESC']) {
    const eqpDir = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT uuid FROM messages WHERE session_id = 's-new' ORDER BY timestamp ${dir}`,
      )
      .all()
      .map((r) => String(r.detail));
    assert.ok(
      eqpDir.some((d) => d.includes('idx_messages_ts')),
      `expected idx_messages_ts for ${dir} session timeline: ${eqpDir.join(' | ')}`,
    );
    assert.equal(
      eqpDir.some((d) => d.includes('USE TEMP B-TREE')),
      false,
      `unexpected temp sort on ${dir} session timeline: ${eqpDir.join(' | ')}`,
    );
  }
  const unorderedFirst = db
    .prepare("SELECT uuid, text FROM messages WHERE session_id = 's-new'")
    .get();
  assert.deepEqual(
    { uuid: unorderedFirst?.uuid, text: unorderedFirst?.text },
    { uuid: 'new-1', text: 'new body 1' },
    'unordered WHERE session_id = ? must return earliest message first for 0.x backwards compatibility',
  );

  db.close();
});

test('overview() cwd fallback and failures() use covering indexes without historical heap scans', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);

  db.prepare(
    'INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    's-remote',
    'Remote session',
    '-remote-proj',
    '/remote-host/workspace/repo',
    '2026-12-20T00:00:00.000Z',
    '2026-12-26T00:00:00.000Z',
    'claude',
  );

  const insMsg = db.prepare(
    'INSERT INTO messages (uuid, session_id, timestamp, role, text, is_meta, visibility, cwd) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
  );
  const insTc = db.prepare(
    'INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json) VALUES (?, ?, ?, ?, ?)',
  );
  const insTr = db.prepare(
    'INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES (?, ?, ?, ?, ?)',
  );

  for (let i = 1; i <= 40; i++) {
    const pad = String(i).padStart(2, '0');
    const callUuid = `cm-${pad}`;
    const resUuid = `rm-${pad}`;
    const tuId = `tu-${pad}`;
    insMsg.run(
      callUuid,
      's-remote',
      `2026-12-25T10:${pad}:00.000Z`,
      'assistant',
      `run cmd ${i}`,
      'visible',
      '/local/peer/repo-subdir',
    );
    insTc.run(tuId, callUuid, 's-remote', 'Bash', JSON.stringify({ cmd: `test-${i}` }));
    insMsg.run(
      resUuid,
      's-remote',
      `2026-12-25T10:${pad}:05.000Z`,
      'user',
      `result ${i}`,
      'visible',
      '/local/peer/repo-subdir',
    );
    const bigErrorOutput = `Exit code 1\n${'stacktrace-line-'.repeat(400)}${i}`;
    insTr.run(tuId, resUuid, 's-remote', bigErrorOutput, i % 2);
  }

  // Intercept SQL executed by overview() and failures() to verify their EXPLAIN QUERY PLANs
  const executedSqls = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    executedSqls.push(sql);
    return origPrepare(sql);
  };

  const api = createQueryApi(db, { cwd: '/local/peer/repo-subdir' });
  const ov = api.overview();
  assert.equal(ov.current_project?.project, '-remote-proj');
  assert.equal(ov.current?.project?.source, 'cwd_messages');

  const cwdSql = executedSqls.find((s) => s.includes('FROM messages m') && s.includes('m.cwd'));
  assert.ok(cwdSql, 'expected overview() to run messages.cwd fallback query');
  const cwdEqp = origPrepare(`EXPLAIN QUERY PLAN ${cwdSql}`)
    .all()
    .map((r) => String(r.detail));
  assert.ok(
    cwdEqp.some((d) => d.includes('COVERING INDEX idx_messages_cwd')),
    `expected COVERING INDEX idx_messages_cwd in overview(), got: ${cwdEqp.join(' | ')}`,
  );

  executedSqls.length = 0;
  const topFailures = api.failures({ limit: 3 });
  assert.deepEqual(
    topFailures.map((f) => f.result.tool_use_id),
    ['tu-40', 'tu-39', 'tu-38'],
  );
  assert.ok(topFailures[0].result.content.endsWith('40'));

  const failureCandidateSql = executedSqls.find((s) => s.includes('FROM tool_results tr'));
  assert.ok(failureCandidateSql, 'expected failures() query over tool_results');
  const failEqp = origPrepare(`EXPLAIN QUERY PLAN ${failureCandidateSql}`)
    .all()
    .map((r) => String(r.detail));
  assert.ok(
    failEqp.some((d) => d.includes('idx_tr_failure_session')),
    `expected idx_tr_failure_session in failures(), got: ${failEqp.join(' | ')}`,
  );
  // Verify the inner matched_failures scan performs zero Column reads on the inner
  // tool_results table heap cursor (cursor opened right before idx_tr_failure_session),
  // probing tool_results PK only in the outer loop for the top-3 winners!
  const failVdbe = origPrepare(`EXPLAIN ${failureCandidateSql}`).all();
  const deferredOnIdx = failVdbe.find(
    (r) => r.opcode === 'DeferredSeek' && failVdbe.some((o) => o.opcode === 'OpenRead' && o.p1 === r.p1),
  );
  assert.ok(deferredOnIdx, 'expected OP_DeferredSeek on inner tool_results candidate scan');
  const innerHeapCursor = deferredOnIdx.p3;
  const innerHeapReads = failVdbe.filter(
    (r) => r.opcode === 'Column' && r.p1 === innerHeapCursor,
  );
  assert.equal(
    innerHeapReads.length,
    0,
    `expected 0 heap Column reads on inner tool_results scan cursor ${innerHeapCursor}, got ${innerHeapReads.length}`,
  );

  db.close();
});

test('migrateCoreSchemaIndexes upgrades a legacy 0.x DB one index per transaction without blocking coreSchemaNeedsMigration or breaking rowid/FTS', () => {
  const dir = makeTempDir('obelisk-1-0-idx-mig-');
  const dbPath = join(dir, 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(buildLegacy0xSchemaSql());
  migrateCoreSchemaColumns(db);

  // Seed rows and verify tc.rowid + FTS before migration
  db.prepare('INSERT INTO sessions (id, project, started_at) VALUES (?, ?, ?)').run(
    's1',
    '-proj',
    '2026-12-20T00:00:00.000Z',
  );
  db.prepare(
    'INSERT INTO messages (uuid, session_id, timestamp, role, text, cwd) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('m1', 's1', '2026-12-20T00:01:00.000Z', 'user', 'unique_fts_needle_alpha', '/work/proj');
  db.prepare('INSERT INTO tool_calls (id, message_uuid, session_id, name) VALUES (?, ?, ?, ?)').run(
    'tc-z-first',
    'm1',
    's1',
    'ZetaTool',
  );
  db.prepare('INSERT INTO tool_calls (id, message_uuid, session_id, name) VALUES (?, ?, ?, ?)').run(
    'tc-a-second',
    'm1',
    's1',
    'AlphaTool',
  );
  db.prepare(
    'INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES (?, ?, ?, ?, 1)',
  ).run('tc-z-first', 'm1', 's1', 'boom');

  // Legacy index layout must NOT mark coreSchemaNeedsMigration true (readers/daemon_active safe)
  assert.equal(coreSchemaNeedsMigration(db), false);
  assert.equal(hasPendingCoreSchemaIndexes(db), true);

  // Step-by-step single-index transactions in strict priority order:
  const stepOrder = [];
  for (let i = 0; i < 12; i++) {
    if (!hasPendingCoreSchemaIndexes(db)) break;
    const res = migrateCoreSchemaIndexes(db, { maxSteps: 1 });
    assert.equal(res.stepsRun, 1);
    stepOrder.push(...res.applied);
  }

  assert.deepEqual(stepOrder, [
    'drop:idx_messages_session',
    'index:idx_sessions_project_start',
    'index:idx_messages_time',
    'index:idx_messages_ts',
    'index:idx_messages_main_timeline',
    'index:idx_messages_cwd',
    'index:idx_tr_failure_session',
    'index:idx_messages_agent',
    'index:idx_messages_subagent_session',
  ]);
  assert.equal(hasPendingCoreSchemaIndexes(db), false);

  // Idempotency: re-running when converged performs 0 DDL steps
  const second = migrateCoreSchemaIndexes(db);
  assert.equal(second.stepsRun, 0);
  assert.equal(second.remaining, 0);

  // Zero-breaking invariants: tc.rowid order, FTS5 recall, and PK metadata
  const tcOrder = db
    .prepare('SELECT tc.id FROM tool_calls tc ORDER BY tc.rowid')
    .all()
    .map((r) => String(r.id));
  assert.deepEqual(tcOrder, ['tc-z-first', 'tc-a-second']);

  const ftsHits = db
    .prepare("SELECT uuid FROM messages_fts WHERE messages_fts MATCH 'unique_fts_needle_alpha'")
    .all();
  assert.equal(ftsHits.length, 1);

  const msgPk = db
    .prepare('PRAGMA table_info(messages)')
    .all()
    .filter((r) => Number(r.pk ?? 0) > 0)
    .map((r) => String(r.name));
  assert.deepEqual(msgPk, ['uuid']);

  db.close();
});

test('configureConnection sets auto_vacuum=INCREMENTAL before WAL on new DBs and applies adaptive bounded cache_size with temp_store=DEFAULT', () => {
  const dir = makeTempDir('obelisk-1-0-autovac-');
  const dbPath = join(dir, 'fresh.sqlite');
  const db = new DatabaseSync(dbPath);
  configureConnection(db, { busyTimeoutMs: 250, totalMemBytes: 2 * 1024 * 1024 * 1024 });
  db.exec(SCHEMA_SQL);

  assert.equal(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum, 2);
  assert.equal(String(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toLowerCase(), 'wal');
  assert.equal(db.prepare('PRAGMA cache_size').get()?.cache_size, -16384);
  assert.equal(db.prepare('PRAGMA temp_store').get()?.temp_store, 0);

  const dbLargeMem = new DatabaseSync(join(dir, 'fresh-large.sqlite'));
  configureConnection(dbLargeMem, { busyTimeoutMs: 250, totalMemBytes: 16 * 1024 * 1024 * 1024 });
  assert.equal(dbLargeMem.prepare('PRAGMA cache_size').get()?.cache_size, -32768);
  dbLargeMem.close();
  db.close();
});

test('runIdleMaintenanceSlice progressively finishes pending indexes, seeds sqlite_stat1, populates Tier 1 sqlite_stat4 histograms, and incrementally vacuums freelist pages', () => {
  const dir = makeTempDir('obelisk-1-0-maint-');
  const dbPath = join(dir, 'maint.sqlite');
  const db = new DatabaseSync(dbPath);
  configureConnection(db, { busyTimeoutMs: 250 });
  db.exec(buildLegacy0xSchemaSql());
  migrateCoreSchemaColumns(db);

  // Seed skewed projects (600 sessions in -proj-huge, 10 in -proj-tiny)
  const insSession = db.prepare(
    'INSERT INTO sessions (id, project, started_at, repo) VALUES (?, ?, ?, ?)',
  );
  db.exec('BEGIN');
  for (let i = 0; i < 600; i++) {
    insSession.run(`huge-${i}`, '-proj-huge', '2026-12-20T00:00:00.000Z', 'tommy/obelisk');
  }
  for (let i = 0; i < 10; i++) {
    insSession.run(`tiny-${i}`, '-proj-tiny', '2026-12-25T00:00:00.000Z', 'tommy/tiny');
  }
  db.exec('COMMIT');

  // Phase 1: slices advance index migrations one step at a time first
  let guard = 0;
  while (hasPendingCoreSchemaIndexes(db) && guard++ < 12) {
    const res = runIdleMaintenanceSlice(db);
    assert.equal(res.kind, 'index_migration');
  }
  assert.equal(hasPendingCoreSchemaIndexes(db), false);

  // Phase 2: cold-start bootstrap seeds sqlite_stat1 and restores analysis_limit = 0
  const seedRes = runIdleMaintenanceSlice(db);
  assert.equal(seedRes.kind, 'bootstrap_stats');
  assert.equal(db.prepare('PRAGMA analysis_limit').get()?.analysis_limit, 0);
  const stat1Count = Number(db.prepare('SELECT COUNT(*) AS c FROM sqlite_stat1').get()?.c ?? 0);
  assert.ok(stat1Count > 0, 'expected sqlite_stat1 rows after bootstrap seed');

  // Phase 3: subsequent idle slices populate full sqlite_stat4 for Tier 1 indexes
  const sliceKinds = [];
  for (let i = 0; i < 15; i++) {
    const s = runIdleMaintenanceSlice(db);
    sliceKinds.push(s.kind);
    if (!s.hasMore && s.kind === 'noop') break;
  }
  assert.ok(sliceKinds.includes('analyze_tier1'), `expected analyze_tier1 in ${sliceKinds.join(',')}`);
  const stat1Proj = Number(
    db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_stat1 WHERE idx = 'idx_sessions_project_start'")
      .get()?.c ?? 0,
  );
  assert.equal(stat1Proj, 1, 'expected sqlite_stat1 entry for idx_sessions_project_start');
  if (hasSqliteStat4Table(db)) {
    const stat4Proj = Number(
      db
        .prepare("SELECT COUNT(*) AS c FROM sqlite_stat4 WHERE idx = 'idx_sessions_project_start'")
        .get()?.c ?? 0,
    );
    assert.ok(stat4Proj > 0, 'expected sqlite_stat4 skew samples for idx_sessions_project_start');
  }
  assert.equal(db.prepare('PRAGMA analysis_limit').get()?.analysis_limit, 0);

  // Phase 4: create > 64 freelist pages on an INCREMENTAL auto_vacuum DB and verify incremental_vacuum(500)
  db.exec('BEGIN');
  const insBlob = db.prepare(
    'INSERT INTO tool_results (tool_use_id, session_id, content, is_error) VALUES (?, ?, ?, 0)',
  );
  const payload = 'x'.repeat(9000);
  for (let i = 0; i < 120; i++) {
    insBlob.run(`bulk-${i}`, 'huge-0', payload);
  }
  db.exec('COMMIT');
  db.exec("DELETE FROM tool_results WHERE tool_use_id LIKE 'bulk-%'");
  const freeBefore = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  assert.ok(freeBefore > 64, `expected > 64 freelist pages before vacuum slice, got ${freeBefore}`);

  const vacSlice = runIdleMaintenanceSlice(db);
  assert.equal(vacSlice.kind, 'incremental_vacuum');
  const freeAfter = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  assert.ok(freeAfter < freeBefore, `expected freelist to shrink (${freeBefore} -> ${freeAfter})`);

  db.close();
});

test('passive CLI refresh converges pending 1.0 indexes past recent_build debounce while ignoreDaemonOwnership and active daemons never run DDL', () => {
  const home = makeTempDir('obelisk-1-0-cli-mig-');
  const obeliskDir = join(home, '.obelisk');
  mkdirSync(obeliskDir, { recursive: true });
  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(buildLegacy0xSchemaSql());
  migrateCoreSchemaColumns(db);
  // Mark __last_build__ fresh right now: pending 1.0 index upgrades must bypass recent_build
  // when no daemon is active, BUT must still respect __app_heartbeat__ / __serve_heartbeat__!
  db.prepare(
    "INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__last_build__', ?, 0)",
  ).run(Date.now());
  db.prepare(
    "INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__serve_heartbeat__', ?, 0)",
  ).run(Date.now());
  db.close();

  // 1. Active daemon owns writes -> passive CLI query must NOT drop/upgrade indexes
  const qPath = join(home, 'q.mjs');
  writeFileSync(qPath, 'return overview().totals.sessions;');
  const whileDaemon = runCli(['--query', qPath], { home });
  assert.equal(whileDaemon.status, 0, whileDaemon.stderr || whileDaemon.stdout);

  const check1 = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(
    hasPendingCoreSchemaIndexes(check1),
    true,
    'passive query must not touch indexes while __serve_heartbeat__ is fresh',
  );
  check1.close();

  // 2. Clear daemon heartbeat -> passive query bypasses fresh __last_build__ to converge 1.0 indexes
  const w = new DatabaseSync(dbPath);
  w.exec("DELETE FROM index_state WHERE jsonl_path = '__serve_heartbeat__'");
  w.close();

  const withoutDaemon = runCli(['--query', qPath], { home });
  assert.equal(withoutDaemon.status, 0, withoutDaemon.stderr || withoutDaemon.stdout);

  const check2 = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(
    hasPendingCoreSchemaIndexes(check2),
    false,
    'passive CLI refresh must converge pending 1.0 indexes even when __last_build__ was recent',
  );
  const stat1Rows = Number(
    check2.prepare('SELECT COUNT(*) AS c FROM sqlite_stat1').get()?.c ?? 0,
  );
  assert.ok(stat1Rows > 0, 'expected bootstrap sqlite_stat1 after passive convergence');
  check2.close();

  // 3. Direct ignoreDaemonOwnership: true carve-out must NEVER run index DDL or maintenance
  const db3 = new DatabaseSync(dbPath);
  db3.exec('DROP INDEX IF EXISTS idx_messages_cwd');
  assert.equal(hasPendingCoreSchemaIndexes(db3), true);
  db3.close();

  // Run buildIndex directly against a custom isolated OBELISK_HOME? buildIndex uses DB_PATH
  // loaded at module init, so verify via subprocess with OBELISK_HOME!
  const probeScript = `
    import { buildIndex } from ${JSON.stringify(new URL('../packages/core/src/indexer.ts', import.meta.url).href)};
    buildIndex({ ignoreDaemonOwnership: true, allowMarkerReplay: false, changedPaths: [${JSON.stringify(join(home, 'nonexistent.jsonl'))}] });
  `;
  const sub = runNodeEval(probeScript, { home });
  assert.equal(sub.status, 0, sub.stderr || sub.stdout);

  const check3 = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(
    hasPendingCoreSchemaIndexes(check3),
    true,
    'ignoreDaemonOwnership: true carve-out must skip DDL index migration and maintenance',
  );
  check3.close();
});

test('configureReadConnection applies bounded adaptive cache_size, temp_store=DEFAULT, POSIX 256 MiB mmap, and disables mmap on win32 without mutating DB', () => {
  const dir = makeTempDir('obelisk-1-0-read-pragma-');
  const dbPath = join(dir, 'read.sqlite');
  const writer = new DatabaseSync(dbPath);
  configureConnection(writer, { busyTimeoutMs: 250 });
  writer.exec(SCHEMA_SQL);
  writer.close();

  const posixRead = new DatabaseSync(dbPath, { readOnly: true });
  configureReadConnection(posixRead, {
    busyTimeoutMs: 250,
    totalMemBytes: 8 * 1024 * 1024 * 1024,
    platform: 'darwin',
  });
  assert.equal(posixRead.prepare('PRAGMA cache_size').get()?.cache_size, -32768);
  assert.equal(posixRead.prepare('PRAGMA temp_store').get()?.temp_store, 0);
  assert.ok(
    Number(posixRead.prepare('PRAGMA mmap_size').get()?.mmap_size ?? 0) > 0,
    'expected non-zero mmap_size on POSIX read connection',
  );
  posixRead.close();

  const winLowMemRead = new DatabaseSync(dbPath, { readOnly: true });
  configureReadConnection(winLowMemRead, {
    busyTimeoutMs: 250,
    totalMemBytes: 3 * 1024 * 1024 * 1024,
    platform: 'win32',
  });
  assert.equal(winLowMemRead.prepare('PRAGMA cache_size').get()?.cache_size, -16384);
  assert.equal(winLowMemRead.prepare('PRAGMA temp_store').get()?.temp_store, 0);
  assert.equal(winLowMemRead.prepare('PRAGMA mmap_size').get()?.mmap_size, 0);
  winLowMemRead.close();
});

test('createResidentReadDbPool reuses POSIX handles, rotates on (dev, ino) atomic swap, and releases handles on win32 idle / Desktop heartbeat', async () => {
  const dir = makeTempDir('obelisk-1-0-res-pool-');
  const dbPath = join(dir, 'obelisk.sqlite');
  const w1 = new DatabaseSync(dbPath);
  configureConnection(w1, { busyTimeoutMs: 250 });
  w1.exec(SCHEMA_SQL);
  w1.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)').run('s-v1', 'Version 1');
  w1.close();

  // 1. POSIX pool keeps the exact same DatabaseSync instance across queries and rotates on (dev, ino) change
  let simulatedWinIno = null;
  const posixPool = createResidentReadDbPool({
    platform: 'linux',
    statFile: (p) => {
      const st = exactStatSync(p);
      return simulatedWinIno === null ? st : { ...st, ino: simulatedWinIno };
    },
  });
  let handle1;
  posixPool.withReadDb(dbPath, (db) => {
    handle1 = db;
    assert.equal(db.prepare('SELECT title FROM sessions WHERE id = ?').get('s-v1')?.title, 'Version 1');
  });
  posixPool.withReadDb(dbPath, (db) => {
    assert.equal(db, handle1, 'expected POSIX resident pool to reuse identical DatabaseSync handle');
  });

  if (process.platform !== 'win32') {
    // Atomically replace obelisk.sqlite with a new inode while handle1 is still open
    const replacementPath = join(dir, 'obelisk.sqlite.next');
    const w2 = new DatabaseSync(replacementPath);
    configureConnection(w2, { busyTimeoutMs: 250 });
    w2.exec(SCHEMA_SQL);
    w2.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)').run('s-v2', 'Version 2');
    w2.close();
    renameSync(replacementPath, dbPath);
  } else {
    // Windows NTFS forbids MoveFileEx overwrite while handle1 is open; mutate via WAL
    // and simulate an inode change via statFile to test the exact POSIX rotation branch.
    const w2 = new DatabaseSync(dbPath);
    configureConnection(w2, { busyTimeoutMs: 250 });
    w2.exec('DELETE FROM sessions');
    w2.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)').run('s-v2', 'Version 2');
    w2.close();
    simulatedWinIno = `${exactStatSync(dbPath).ino}-rotated`;
  }

  posixPool.withReadDb(dbPath, (db) => {
    assert.notEqual(db, handle1, 'expected resident pool to rotate DatabaseSync on (dev, ino) change');
    assert.equal(db.prepare('SELECT title FROM sessions WHERE id = ?').get('s-v2')?.title, 'Version 2');
  });
  posixPool.close();

  // 2. Win32 pool reuses handle inside burst window, auto-closes after idle timeout,
  //    and skips caching completely when __app_heartbeat__ is fresh (ADR-0022 §4)
  const winPool = createResidentReadDbPool({ platform: 'win32', winIdleCloseMs: 40 });
  let winHandle1;
  winPool.withReadDb(dbPath, (db) => {
    winHandle1 = db;
  });
  winPool.withReadDb(dbPath, (db) => {
    assert.equal(db, winHandle1, 'expected win32 pool to reuse handle during active burst');
  });
  assert.equal(winPool.hasOpenHandle(), true);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(winPool.hasOpenHandle(), false, 'expected win32 idle timer to release handle');

  // Fresh Desktop __app_heartbeat__ -> win32 closes immediately on return
  const w3 = new DatabaseSync(dbPath);
  w3.prepare(
    "INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__app_heartbeat__', ?, 0)",
  ).run(Date.now());
  w3.close();

  winPool.withReadDb(dbPath, (db) => {
    assert.equal(db.prepare('SELECT title FROM sessions WHERE id = ?').get('s-v2')?.title, 'Version 2');
  });
  assert.equal(
    winPool.hasOpenHandle(),
    false,
    'expected win32 pool not to retain handle when __app_heartbeat__ is fresh',
  );
  winPool.close();
});

test('QueryPool child query-worker reuses resident read-only DB across queries and sees atomic file replacement on the same worker PID', async () => {
  const dir = makeTempDir('obelisk-1-0-qpool-swap-');
  const dbPath = join(dir, 'obelisk.sqlite');
  const w1 = new DatabaseSync(dbPath);
  configureConnection(w1, { busyTimeoutMs: 250 });
  w1.exec(SCHEMA_SQL);
  w1.prepare('INSERT INTO sessions (id, title, project) VALUES (?, ?, ?)').run(
    's-first',
    'Before atomic swap',
    '-proj-swap',
  );
  w1.close();

  const pool = createQueryPool({
    dbPath,
    concurrency: 1,
    minIdleWorkers: 1,
    prewarm: true,
  });
  try {
    const r1 = await pool.runQuery({
      script: "return sql('SELECT id, title FROM sessions');",
    });
    assert.deepEqual(r1, [{ id: 's-first', title: 'Before atomic swap' }]);
    const pidBefore = pool.workerPids()[0];
    assert.ok(typeof pidBefore === 'number' && pidBefore > 0);

    // Atomically swap obelisk.sqlite on disk while the resident worker stays alive
    const nextPath = join(dir, 'obelisk.sqlite.tmp');
    const w2 = new DatabaseSync(nextPath);
    configureConnection(w2, { busyTimeoutMs: 250 });
    w2.exec(SCHEMA_SQL);
    w2.prepare('INSERT INTO sessions (id, title, project) VALUES (?, ?, ?)').run(
      's-second',
      'After atomic swap',
      '-proj-swap',
    );
    w2.close();
    if (process.platform === 'win32') {
      // Wait past the 1,500ms win32 burst-idle window so the warm query-worker releases
      // its Win32 SQLite file handle (!FILE_SHARE_DELETE) before atomic swap (ADR-0022 §4).
      await new Promise((r) => setTimeout(r, 1750));
      let swapped = false;
      let lastSwapErr = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          renameSync(nextPath, dbPath);
          swapped = true;
          break;
        } catch (err) {
          lastSwapErr = err;
          if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          throw err;
        }
      }
      if (!swapped) throw lastSwapErr;
    } else {
      renameSync(nextPath, dbPath);
    }

    const r2 = await pool.runQuery({
      script: "return sql('SELECT id, title FROM sessions');",
    });
    assert.deepEqual(r2, [{ id: 's-second', title: 'After atomic swap' }]);
    assert.equal(pool.workerPids()[0], pidBefore, 'expected same warm query-worker PID');
  } finally {
    await pool.close();
  }
});

test('compactDatabase and CLI "obelisk compact" upgrade legacy auto_vacuum=NONE DBs, enforce disk-space and Desktop heartbeat guards, stay local under remote.json, and support --incremental', () => {
  const home = makeTempDir('obelisk-1-0-compact-');
  const obeliskDir = join(home, '.obelisk');
  mkdirSync(obeliskDir, { recursive: true });
  const dbPath = join(obeliskDir, 'obelisk.sqlite');

  // Create a legacy 0.x WAL DB with auto_vacuum = NONE (0), outdated indexes, and heavy freelist bloat
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec('PRAGMA journal_mode = WAL;');
  legacyDb.exec(buildLegacy0xSchemaSql());
  migrateCoreSchemaColumns(legacyDb);
  assert.equal(legacyDb.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum, 0);

  legacyDb.prepare('INSERT INTO sessions (id, project, started_at) VALUES (?, ?, ?)').run(
    's-keep',
    '-proj-compact',
    '2026-12-25T00:00:00.000Z',
  );
  legacyDb.prepare(
    'INSERT INTO messages (uuid, session_id, timestamp, role, text) VALUES (?, ?, ?, ?, ?)',
  ).run('m-keep', 's-keep', '2026-12-25T00:01:00.000Z', 'user', 'compact_survivor_fts_token');

  legacyDb.exec('BEGIN');
  const insWaste = legacyDb.prepare(
    'INSERT INTO tool_results (tool_use_id, session_id, content, is_error) VALUES (?, ?, ?, 0)',
  );
  const wastePayload = 'W'.repeat(9500);
  for (let i = 0; i < 200; i++) {
    insWaste.run(`waste-${i}`, 's-keep', wastePayload);
  }
  legacyDb.exec('COMMIT');
  legacyDb.exec("DELETE FROM tool_results WHERE tool_use_id LIKE 'waste-%'");
  legacyDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const freeBefore = Number(legacyDb.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  assert.ok(freeBefore > 100, `expected > 100 freelist pages in legacy DB, got ${freeBefore}`);
  legacyDb.close();

  // 1. --incremental on auto_vacuum = NONE fails honestly before mutating
  assert.throws(
    () => compactDatabase({ dbPath, incremental: true }),
    /auto_vacuum=NONE[\s\S]*without --incremental/i,
  );

  // 2. Insufficient free disk space fails fast before mutating
  assert.throws(
    () => compactDatabase({ dbPath, availableDiskBytesOverride: 1024 }),
    /Insufficient free disk space/i,
  );

  // 3. Active Desktop Obelisk.app (__app_heartbeat__) refuses cleanly
  const hbDb = new DatabaseSync(dbPath);
  hbDb.prepare(
    "INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__app_heartbeat__', ?, 0)",
  ).run(Date.now());
  hbDb.close();

  const blockedCli = runCli(['compact', '--json'], { home });
  assert.notEqual(blockedCli.status, 0);
  assert.match(blockedCli.stderr + blockedCli.stdout, /Obelisk\.app/i);

  const clrDb = new DatabaseSync(dbPath);
  clrDb.exec("DELETE FROM index_state WHERE jsonl_path = '__app_heartbeat__'");
  clrDb.close();

  // 4. Configure a fake unreachable remote.json to prove `obelisk compact` stays 100% local-only
  writeFileSync(
    join(obeliskDir, 'remote.json'),
    JSON.stringify({
      version: 1,
      url: 'http://127.0.0.1:9',
      token: 'obk_fake_token_not_contacted_000000',
      machine_id: 'm_0123456789abcdef0123456789abcdef',
      machine_secret: 'sec_fake',
      machine_name: 'client',
      autostart: false,
    }),
  );

  // 5. Run full `obelisk compact --json` via CLI
  const fullCli = runCli(['compact', '--json'], { home });
  assert.equal(fullCli.status, 0, fullCli.stderr || fullCli.stdout);
  const fullSummary = JSON.parse(fullCli.stdout);
  assert.equal(fullSummary.ok, true);
  assert.equal(fullSummary.mode, 'full');
  assert.equal(fullSummary.autoVacuum, 'incremental');
  assert.ok(
    fullSummary.afterBytes < fullSummary.beforeBytes,
    `expected file size to shrink (${fullSummary.beforeBytes} -> ${fullSummary.afterBytes})`,
  );
  assert.ok(fullSummary.reclaimedBytes > 500_000);

  // Verify upgraded DB state: auto_vacuum = 2, 0 pending 1.0 indexes, stat4 populated, FTS intact
  const verifyDb = new DatabaseSync(dbPath);
  assert.equal(verifyDb.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum, 2);
  assert.equal(hasPendingCoreSchemaIndexes(verifyDb), false);
  assert.equal(
    verifyDb
      .prepare("SELECT uuid FROM messages_fts WHERE messages_fts MATCH 'compact_survivor_fts_token'")
      .all().length,
    1,
  );
  const stat1AfterCompact = Number(
    verifyDb.prepare('SELECT COUNT(*) AS c FROM sqlite_stat1').get()?.c ?? 0,
  );
  assert.ok(stat1AfterCompact > 0, 'expected sqlite_stat1 populated after full compact');
  if (hasSqliteStat4Table(verifyDb)) {
    const stat4Count = Number(
      verifyDb.prepare('SELECT COUNT(*) AS c FROM sqlite_stat4').get()?.c ?? 0,
    );
    assert.ok(stat4Count > 0, 'expected sqlite_stat4 populated after full compact');
  }

  // 6. Generate new freelist pages on the now-INCREMENTAL DB and run `obelisk compact --incremental --json`
  verifyDb.exec('BEGIN');
  const insMore = verifyDb.prepare(
    'INSERT INTO tool_results (tool_use_id, session_id, content, is_error) VALUES (?, ?, ?, 0)',
  );
  for (let i = 0; i < 120; i++) {
    insMore.run(`inc-${i}`, 's-keep', wastePayload);
  }
  verifyDb.exec('COMMIT');
  verifyDb.exec("DELETE FROM tool_results WHERE tool_use_id LIKE 'inc-%'");
  verifyDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  verifyDb.close();

  const incCli = runCli(['compact', '--incremental', '--json'], { home });
  assert.equal(incCli.status, 0, incCli.stderr || incCli.stdout);
  const incSummary = JSON.parse(incCli.stdout);
  assert.equal(incSummary.ok, true);
  assert.equal(incSummary.mode, 'incremental');
  assert.equal(incSummary.freelistAfter, 0);
  assert.ok(incSummary.afterBytes < incSummary.beforeBytes);

  // 7. --help documents `compact`
  const helpCli = runCli(['compact', '--help'], { home });
  assert.equal(helpCli.status, 0);
  assert.match(helpCli.stdout, /obelisk compact/);
  assert.match(helpCli.stdout, /--incremental/);
});

test('branch review regressions: main_timeline covering upgrade, Desktop idle continuation, resident stat4 schema_version reload, 2x WAL compact preflight, isBeginBusyFailure diagnostics, win32 stat failure cleanup, pre-repo installSchema safety, and Tier 2 idx_messages_cwd', () => {
  const dir = makeTempDir('obelisk-1-0-review-fixes-');

  // Finding #5: contended BEGIN IMMEDIATE in migrateCoreSchemaIndexes / runIdleMaintenanceSlice
  // attaches WriteTxDiagnostics (`phase: 'begin'`) so `isBeginBusyFailure(err)` is true.
  const busyPath = join(dir, 'busy.sqlite');
  const busySetup = new DatabaseSync(busyPath);
  configureConnection(busySetup, { busyTimeoutMs: 50 });
  busySetup.exec(buildLegacy0xSchemaSql());
  migrateCoreSchemaColumns(busySetup);
  const holder = new DatabaseSync(busyPath);
  holder.exec('PRAGMA busy_timeout = 50; BEGIN IMMEDIATE;');
  let caughtBusy = null;
  try {
    migrateCoreSchemaIndexes(busySetup, { maxSteps: 1 });
  } catch (err) {
    caughtBusy = err;
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
    busySetup.close();
  }
  assert.ok(caughtBusy, 'expected SQLITE_BUSY while another connection holds BEGIN IMMEDIATE');
  assert.equal(
    isBeginBusyFailure(caughtBusy),
    true,
    'expected migrateCoreSchemaIndexes busy error to satisfy isBeginBusyFailure()',
  );

  // Finding #3 + Minor #1 + Declined #1:
  // - Tier 1 ANALYZE bumps schema_version so an ALREADY-OPEN resident read-only DatabaseSync
  //   automatically reloads new sqlite_stat4 rows;
  // - Dropping/recreating an index invalidates its stat watermark so the next slice re-analyzes it;
  // - idx_messages_cwd is Tier 2 (bounded analysis_limit), not Tier 1 full-scan.
  const statPath = join(dir, 'stat-reload.sqlite');
  const statWriter = new DatabaseSync(statPath);
  configureConnection(statWriter, { busyTimeoutMs: 250 });
  statWriter.exec(SCHEMA_SQL);
  statWriter.exec('BEGIN');
  const insSess = statWriter.prepare(
    'INSERT INTO sessions (id, project, started_at) VALUES (?, ?, ?)',
  );
  for (let i = 0; i < 520; i++) {
    insSess.run(`big-${i}`, '-proj-skewed', '2026-12-20T00:00:00.000Z');
  }
  insSess.run('one-small', '-proj-rare', '2026-12-25T00:00:00.000Z');
  statWriter.exec('COMMIT');

  // Seed bootstrap_stats ONLY (sqlite_stat4 still has 0 rows)
  const boot = runIdleMaintenanceSlice(statWriter);
  assert.equal(boot.kind, 'bootstrap_stats');

  // Open resident read pool BEFORE Tier 1 sqlite_stat4 exists
  const resPool = createResidentReadDbPool({ platform: 'darwin' });
  let schemaVerBefore = 0;
  resPool.withReadDb(statPath, (rdb) => {
    schemaVerBefore = Number(rdb.prepare('PRAGMA schema_version').get()?.schema_version ?? 0);
    // Warm SQLite's internal schema/stat cache on this connection
    rdb.prepare("SELECT id FROM sessions WHERE project = '-proj-rare'").all();
  });

  // Run Tier 1 slices on writer
  const tier1Targets = [];
  for (let i = 0; i < 12; i++) {
    const sl = runIdleMaintenanceSlice(statWriter);
    if (sl.kind === 'analyze_tier1' && sl.target) tier1Targets.push(sl.target);
    if (!sl.hasMore && sl.kind === 'noop') break;
  }
  assert.equal(
    tier1Targets.includes('idx_messages_cwd'),
    false,
    'idx_messages_cwd scales O(messages) and must belong to Tier 2, not Tier 1',
  );

  let schemaVerAfter = 0;
  resPool.withReadDb(statPath, (rdb) => {
    schemaVerAfter = Number(rdb.prepare('PRAGMA schema_version').get()?.schema_version ?? 0);
  });
  assert.ok(
    schemaVerAfter > schemaVerBefore,
    `expected Tier 1 ANALYZE to bump schema_version (${schemaVerBefore} -> ${schemaVerAfter}) so resident readers reload sqlite_stat4`,
  );
  resPool.close();

  // Minor #1: if an index is dropped and recreated, its stat1 entry disappears and the next
  // idle slice must re-analyze it without waiting for +5% row growth
  statWriter.exec('DROP INDEX idx_sessions_project_start');
  migrateCoreSchemaIndexes(statWriter);
  const healSlice = runIdleMaintenanceSlice(statWriter);
  assert.equal(healSlice.kind, 'analyze_tier1');
  assert.equal(healSlice.target, 'idx_sessions_project_start');
  statWriter.close();

  // Finding #4: full `obelisk compact` on same-volume DB + temp dir requires >= 2x DB size + headroom
  const vacPath = join(dir, 'vac2x.sqlite');
  const vacDb = new DatabaseSync(vacPath);
  configureConnection(vacDb, { busyTimeoutMs: 250 });
  vacDb.exec(SCHEMA_SQL);
  vacDb.exec('BEGIN');
  const insTr = vacDb.prepare(
    'INSERT INTO tool_results (tool_use_id, session_id, content, is_error) VALUES (?, ?, ?, 0)',
  );
  const chunk = 'Z'.repeat(9000);
  for (let i = 0; i < 400; i++) insTr.run(`v-${i}`, 's', chunk);
  vacDb.exec('COMMIT');
  vacDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  vacDb.close();
  const vacSizeBytes = readFileSync(vacPath).byteLength;
  assert.ok(vacSizeBytes > 2_000_000);
  // 1.5x + 256 MiB would have falsely passed 1x preflight, but must fail 2x same-volume WAL VACUUM preflight!
  const onePointFiveXPlusHeadroom = Math.floor(vacSizeBytes * 1.5) + 256 * 1024 * 1024;
  assert.throws(
    () =>
      compactDatabase({
        dbPath: vacPath,
        availableDiskBytesOverride: onePointFiveXPlusHeadroom,
        sameTempFilesystemOverride: true,
      }),
    /Insufficient free disk space/i,
  );

  // Finding #6: win32 resident pool closes cached handle if exactStatSync throws ENOENT during burst window
  const winPath = join(dir, 'win-enoent.sqlite');
  const winSetup = new DatabaseSync(winPath);
  winSetup.exec(SCHEMA_SQL);
  winSetup.close();
  let failWinStat = false;
  const winPool = createResidentReadDbPool({
    platform: 'win32',
    winIdleCloseMs: 5000,
    statFile: (p) => {
      if (failWinStat) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${p}'`), {
          code: 'ENOENT',
        });
      }
      return exactStatSync(p);
    },
  });
  winPool.withReadDb(winPath, (rdb) => {
    rdb.prepare('SELECT COUNT(*) FROM sessions').get();
  });
  assert.equal(winPool.hasOpenHandle(), true);
  failWinStat = true;
  assert.throws(() => winPool.withReadDb(winPath, () => {}), /ENOENT/);
  assert.equal(
    winPool.hasOpenHandle(),
    false,
    'expected win32 pool to close cached handle when stat fails on missing DB path',
  );
  // Proves real OS file-handle closure even on Windows NTFS (!FILE_SHARE_DELETE)
  unlinkSync(winPath);

  // Finding #7: installCoreSchema on a populated legacy DB missing `sessions.repo` adds columns
  // BEFORE running schema DDL (no `no such column: repo`) and defers all 1.0 covering index rebuilds
  const oldColPath = join(dir, 'pre-repo.sqlite');
  const oldColDb = new DatabaseSync(oldColPath);
  oldColDb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, project TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, git_branch TEXT, version TEXT, message_count INTEGER DEFAULT 0, jsonl_path TEXT);
    CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, type TEXT, parent_uuid TEXT, timestamp TEXT, role TEXT, text TEXT, is_sidechain INTEGER DEFAULT 0, agent_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cwd TEXT, skill TEXT, turn_duration_ms INTEGER);
    CREATE TABLE tool_calls (id TEXT PRIMARY KEY, message_uuid TEXT, session_id TEXT, name TEXT, input_json TEXT, file_path TEXT);
    CREATE TABLE tool_results (tool_use_id TEXT PRIMARY KEY, message_uuid TEXT, session_id TEXT, content TEXT, file_path TEXT, is_error INTEGER DEFAULT 0);
    INSERT INTO sessions (id, project, started_at) VALUES ('s-pre', '-p', '2026-01-01T00:00:00Z');
    INSERT INTO messages (uuid, session_id, timestamp, role, text, cwd) VALUES ('m-pre', 's-pre', '2026-01-01T00:00:00Z', 'user', 'hi', '/tmp/p');
  `);
  installCoreSchema(oldColDb);
  assert.equal(coreSchemaNeedsMigration(oldColDb), false);
  // Populated table covering indexes must remain deferred for migrateCoreSchemaIndexes!
  assert.equal(hasPendingCoreSchemaIndexes(oldColDb), true);
  oldColDb.close();

  // Finding #2: Desktop app/src/main/indexer.ts exposes `hasMoreMaintenance` and `runMaintenanceSlice`
  // so idle Desktop sessions converge all covering indexes and Tier 1 stats without waiting 25-55 min!
  const appDir = join(dir, 'app-home');
  mkdirSync(join(appDir, '.claude', 'projects'), { recursive: true });
  const appDbPath = join(appDir, 'obelisk.sqlite');
  const appSeed = new DatabaseSync(appDbPath);
  appSeed.exec('PRAGMA journal_mode = WAL;');
  appSeed.exec(buildLegacy0xSchemaSql());
  migrateCoreSchemaColumns(appSeed);
  appSeed.prepare('INSERT INTO sessions (id, project, started_at) VALUES (?, ?, ?)').run(
    's-app',
    '-app-proj',
    '2026-12-25T00:00:00.000Z',
  );
  appSeed.close();

  // Inject node:sqlite compatibility wrapper matching better-sqlite3 constructor shape for indexer.ts
  class NodeSqliteAsBetter {
    constructor(p, opts) {
      this._db = opts?.readonly ? new DatabaseSync(p, { readOnly: true }) : new DatabaseSync(p);
    }
    get inTransaction() {
      return this._db.isTransaction;
    }
    exec(sql) {
      return this._db.exec(sql);
    }
    prepare(sql) {
      return this._db.prepare(sql);
    }
    pragma(s) {
      return this._db.exec(`PRAGMA ${s}`);
    }
    close() {
      return this._db.close();
    }
  }

  const appBuildRes = buildAppIndex({
    dbPath: appDbPath,
    claudeDir: join(appDir, '.claude'),
    projectsDir: join(appDir, '.claude', 'projects'),
    providerSettings: { retiredProviders: ['codex', 'copilot', 'kimi', 'kiro', 'opencode', 'pi', 'omp', 'deepseek', 'dsbot', 'hermes', 'devin', 'zcode', 'minimax', 'antigravity', 'antigravity-cli', 'codexhost-antigravity'] },
    DatabaseImpl: NodeSqliteAsBetter,
  });
  assert.equal(
    appBuildRes.hasMoreMaintenance,
    true,
    'expected Desktop buildIndex to report hasMoreMaintenance: true when index steps remain',
  );

  let slices = 0;
  while (slices++ < 25) {
    const sl = runAppMaintenanceSlice({ dbPath: appDbPath, DatabaseImpl: NodeSqliteAsBetter });
    if (!sl.hasMore) break;
  }
  const appCheck = new DatabaseSync(appDbPath, { readOnly: true });
  assert.equal(hasPendingCoreSchemaIndexes(appCheck), false);
  assert.ok(
    Number(appCheck.prepare('SELECT COUNT(*) AS c FROM sqlite_stat1').get()?.c ?? 0) > 0,
    'expected Desktop idle maintenance slices to converge indexes and stats',
  );
  appCheck.close();
});




