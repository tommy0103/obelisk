// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  FTS_TRIGGERS_READY_MARKER,
  TOOL_ERRORS_FTS_READY_MARKER,
  ensureFtsReady,
  ensureToolErrorsFtsReady,
} from '../packages/core/src/index-finalize.ts';
import { persist } from '../packages/core/src/persist.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { buildIndex as buildAppIndex } from '../app/src/main/indexer.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const require = createRequire(import.meta.url);
const appRequire = createRequire(new URL('../app/package.json', import.meta.url));
const { DatabaseSync } = require('node:sqlite');
const BetterSqlite = appRequire('better-sqlite3');
const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return db;
}

function writeClaudeToolTranscript(home, sessionId, { errorText, okText }) {
  const projectDir = join(home, '.claude', 'projects', '-work-errfts');
  mkdirSync(projectDir, { recursive: true });
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, [
    {
      uuid: `${sessionId}-u1`, type: 'user', timestamp: '2026-09-01T10:00:00Z', cwd: '/work/errfts',
      message: { role: 'user', content: 'Run the verification script' },
    },
    {
      uuid: `${sessionId}-a1`, parentUuid: `${sessionId}-u1`, type: 'assistant', timestamp: '2026-09-01T10:00:01Z', cwd: '/work/errfts',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu-err', name: 'Bash', input: { command: 'npm test' } },
          { type: 'tool_use', id: 'tu-ok', name: 'Bash', input: { command: 'echo ok' } },
        ],
      },
    },
    {
      uuid: `${sessionId}-u2`, parentUuid: `${sessionId}-a1`, type: 'user', timestamp: '2026-09-01T10:00:02Z', cwd: '/work/errfts',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-err', content: errorText, is_error: true },
          { type: 'tool_result', tool_use_id: 'tu-ok', content: okText, is_error: false },
        ],
      },
    },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  return { claudeDir: join(home, '.claude'), jsonlPath };
}

function* toolResultSession({ sessionId, toolUseId, content, isError }) {
  yield {
    kind: 'message', uuid: `${sessionId}-m1`, session_id: sessionId,
    type: 'user', parent_uuid: null, timestamp: '2026-09-01T10:00:00Z',
    role: 'user', text: 'check tool result', content_type: 'text', is_meta: 0,
    visibility: 'visible', model: null, is_sidechain: 0, agent_id: null,
    input_tokens: null, output_tokens: null, cwd: '/work/p', skill: null, source: 'claude',
  };
  yield {
    kind: 'tool_call', id: toolUseId, message_uuid: `${sessionId}-m1`, session_id: sessionId,
    name: 'Bash', presentation: 'default', input_json: '{"command":"run"}', file_path: null,
  };
  yield {
    kind: 'tool_result', tool_use_id: toolUseId, message_uuid: `${sessionId}-m1`, session_id: sessionId,
    content, file_path: null, is_error: isError,
  };
  yield {
    kind: 'session', id: sessionId, title: 'Tool error test', project: '-work-p',
    started_at: '2026-09-01T10:00:00Z', ended_at: '2026-09-01T10:00:00Z',
    git_branch: null, version: null, message_count: 1, countMode: 'total',
    jsonl_path: `/source/${sessionId}.jsonl`, source: 'claude',
  };
  return '1:1';
}

test('CLI initial build indexes only is_error=1 tool results, leaves search() unchanged, and exposes tool_errors_fts in help/sql', () => {
  const home = makeTempDir('obelisk-tool-err-cli-');
  writeClaudeToolTranscript(home, 'sid-cli-1', {
    errorText: 'FATAL_ERRFTS_UNIQUE_TOKEN: missing symbol',
    okText: 'OK_SUCCESS_ONLY_TOKEN: build green',
  });
  const build = runCli(['--build'], { home });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const queryPath = join(home, 'query.mjs');
  writeFileSync(queryPath, `
    const tables = help('tables');
    const schema = help('table:tool_errors_fts');
    const defaultSearch = search('FATAL_ERRFTS_UNIQUE_TOKEN');
    const errHits = sql(\`
      SELECT tr.tool_use_id, tc.name, s.id AS session_id, snippet(tool_errors_fts, 2, '', '', '...', 12) AS snip
      FROM tool_errors_fts tef
      JOIN tool_results tr ON tr.rowid = tef.rowid
      LEFT JOIN tool_calls tc ON tc.id = tr.tool_use_id
      JOIN messages m ON m.uuid = tr.message_uuid
      JOIN sessions s ON s.id = tr.session_id
      WHERE tool_errors_fts MATCH ?
        AND COALESCE(m.visibility, 'visible') = 'visible'
        AND COALESCE(m.is_meta, 0) = 0
    \`, 'FATAL_ERRFTS_UNIQUE_TOKEN');
    const okHits = sql("SELECT rowid FROM tool_errors_fts WHERE tool_errors_fts MATCH 'OK_SUCCESS_ONLY_TOKEN'");
    return { tables, columns: schema.columns.map(c => c.name), defaultSearch, errHits, okHits };
  `);
  const queried = runCli(['--query', queryPath], { home });
  assert.equal(queried.status, 0, queried.stderr || queried.stdout);
  const out = JSON.parse(queried.stdout);
  assert.ok(out.tables.includes('tool_errors_fts'));
  assert.deepEqual(out.columns, ['tool_use_id', 'session_id', 'content']);
  assert.deepEqual(out.defaultSearch, [], 'search() defaults must remain message-only');
  assert.equal(out.errHits.length, 1);
  assert.equal(out.errHits[0].session_id, 'sid-cli-1');
  assert.equal(out.errHits[0].name, 'Bash');
  assert.match(out.errHits[0].snip, /FATAL_ERRFTS_UNIQUE_TOKEN/);
  assert.deepEqual(out.okHits, [], 'successful tool_results must never enter tool_errors_fts');

  // CLI --build (force rebuild) must restore all tool_errors_fts_* triggers for subsequent incremental writes.
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const dbCheck = new DatabaseSync(dbPath);
  const triggerNames = dbCheck.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'tool_errors_fts_%' ORDER BY name",
  ).all().map(r => r.name);
  assert.deepEqual(triggerNames, ['tool_errors_fts_ad', 'tool_errors_fts_ai', 'tool_errors_fts_au']);
  dbCheck.prepare(
    "INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES ('tu-post-force', 'sid-cli-1-u2', 'sid-cli-1', 'POST_FORCE_INCREMENTAL_ERR', 1)",
  ).run();
  assert.equal(
    dbCheck.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'POST_FORCE_INCREMENTAL_ERR'").get().n,
    1,
    'restored CLI triggers must maintain tool_errors_fts after --build force rebuild',
  );
  dbCheck.close();
});

test('app initial build and force repair populate and converge tool_errors_fts on better-sqlite3', () => {
  const home = makeTempDir('obelisk-tool-err-app-');
  const { claudeDir } = writeClaudeToolTranscript(home, 'sid-app-1', {
    errorText: 'APP_ERRFTS_NEEDLE failure',
    okText: 'APP_OK_IGNORED_NEEDLE success',
  });
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const first = buildAppIndex({ claudeDir, dbPath, DatabaseImpl: BetterSqlite });
  assert.equal(first.ftsRebuilt, true);

  let db = new BetterSqlite(dbPath);
  assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(TOOL_ERRORS_FTS_READY_MARKER));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'APP_ERRFTS_NEEDLE'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'APP_OK_IGNORED_NEEDLE'").get().n, 0);

  // Poison tool_errors_fts and trap tool_errors_fts_ad to prove force rebuild drops triggers and repairs cleanly.
  db.prepare('INSERT INTO tool_errors_fts(rowid, tool_use_id, session_id, content) VALUES (?, ?, ?, ?)')
    .run(999999, 'stale-id', 'sid-app-1', 'POISON_TOOL_ERR_NEEDLE');
  db.exec('DROP TRIGGER tool_errors_fts_ad');
  db.exec(`
    CREATE TRIGGER tool_errors_fts_ad AFTER DELETE ON tool_results BEGIN
      SELECT RAISE(FAIL, 'tool_errors_fts_ad fired during force rebuild');
    END;
  `);
  db.close();

  const repaired = buildAppIndex({ claudeDir, dbPath, DatabaseImpl: BetterSqlite, force: true });
  assert.equal(repaired.ftsRebuilt, true);

  db = new BetterSqlite(dbPath);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'POISON_TOOL_ERR_NEEDLE'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'APP_ERRFTS_NEEDLE'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_errors_fts').get().n, 1);
  const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='tool_errors_fts_ad'").get();
  assert.match(trigger.sql, /DELETE FROM tool_errors_fts/);
  db.close();
});

test('existing index backfills tool_errors_fts once without rebuilding messages_fts or replaying providers', () => {
  const db = freshDb();
  db.prepare("INSERT INTO sessions (id, project, source) VALUES ('legacy-s', '-p', 'claude')").run();
  db.prepare("INSERT INTO messages (uuid, session_id, type, role, text, content_type, source) VALUES ('m1', 'legacy-s', 'user', 'user', 'hello', 'text', 'claude')").run();
  // Simulate pre-#256 DB: drop tool_errors_fts & triggers, insert rows, mark old __fts_triggers_ready__ only.
  db.exec('DROP TRIGGER tool_errors_fts_ai; DROP TRIGGER tool_errors_fts_ad; DROP TRIGGER tool_errors_fts_au; DROP TABLE tool_errors_fts;');
  db.prepare("INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES ('tr-err', 'm1', 'legacy-s', 'LEGACY_ERROR_BACKFILL', 1)").run();
  db.prepare("INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES ('tr-ok', 'm1', 'legacy-s', 'LEGACY_OK_EXCLUDED', 0)").run();
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)')
    .run(FTS_TRIGGERS_READY_MARKER, Date.now());
  db.prepare("INSERT INTO messages_fts(rowid, uuid, session_id, text) VALUES (999999, 'poison', 'legacy-s', 'LEGACY_MSG_POISON')").run();

  // Upgrade schema installs empty tool_errors_fts + triggers; finalize backfills only tool_errors_fts.
  db.exec(SCHEMA);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_errors_fts').get().n, 0);

  assert.equal(ensureFtsReady(db), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'LEGACY_ERROR_BACKFILL'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'LEGACY_OK_EXCLUDED'").get().n, 0);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'LEGACY_MSG_POISON'").get().n,
    1,
    'existing messages_fts must not be rebuilt when only tool_errors_fts needs backfill',
  );
  assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(TOOL_ERRORS_FTS_READY_MARKER));

  // Subsequent ordinary finalize skips both FTS indexes.
  assert.equal(ensureFtsReady(db), false);
  db.close();
});

test('incremental persist UPSERT, error-to-success, success-to-error, and session deletion stay duplicate-free', () => {
  const db = freshDb();
  ensureFtsReady(db);
  const unit = { key: '/source/s-inc.jsonl', sessionId: 's-inc', project: '-work-p' };
  const matchCount = term => db.prepare('SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH ?').get(term).n;

  // Initial failed tool result.
  persist(db, unit, toolResultSession({ sessionId: 's-inc', toolUseId: 'tu-1', content: 'FIRST_FAIL_TOKEN', isError: 1 }));
  assert.equal(matchCount('FIRST_FAIL_TOKEN'), 1);

  // UPSERT updating failed text (1 -> 1): retracts old text and indexes new without duplicates.
  persist(db, unit, toolResultSession({ sessionId: 's-inc', toolUseId: 'tu-1', content: 'UPDATED_FAIL_TOKEN', isError: 1 }));
  assert.equal(matchCount('FIRST_FAIL_TOKEN'), 0);
  assert.equal(matchCount('UPDATED_FAIL_TOKEN'), 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_errors_fts').get().n, 1);

  // Error-to-success transition (1 -> 0): retracts failed text cleanly.
  persist(db, unit, toolResultSession({ sessionId: 's-inc', toolUseId: 'tu-1', content: 'NOW_SUCCEEDED_TOKEN', isError: 0 }));
  assert.equal(matchCount('UPDATED_FAIL_TOKEN'), 0);
  assert.equal(matchCount('NOW_SUCCEEDED_TOKEN'), 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_errors_fts').get().n, 0);

  // Success-to-error transition (0 -> 1): adds failed text cleanly.
  persist(db, unit, toolResultSession({ sessionId: 's-inc', toolUseId: 'tu-1', content: 'REGRESSED_FAIL_TOKEN', isError: 1 }));
  assert.equal(matchCount('REGRESSED_FAIL_TOKEN'), 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_errors_fts').get().n, 1);

  // Session deletion cascade removes failed tool entries.
  persist(db, unit, (function* () { yield { kind: 'delete-session', sessionId: 's-inc' }; return '2:1'; })());
  assert.equal(matchCount('REGRESSED_FAIL_TOKEN'), 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_errors_fts').get().n, 0);
  db.close();
});

test('injected backfill failure rolls back readiness and a subsequent run heals cleanly', () => {
  const db = freshDb();
  db.prepare("INSERT INTO sessions (id, project, source) VALUES ('s-fail', '-p', 'claude')").run();
  db.prepare("INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES ('tu-f1', 'm1', 's-fail', 'RECOVERABLE_ERR_TOKEN', 1)").run();
  db.exec('DELETE FROM tool_errors_fts');

  // Inject a failure during the readiness marker write inside a caller-owned transaction.
  db.exec(`
    CREATE TEMP TRIGGER fail_marker_once BEFORE INSERT ON main.index_state
    WHEN new.jsonl_path = '${TOOL_ERRORS_FTS_READY_MARKER}' BEGIN
      SELECT RAISE(ABORT, 'injected backfill failure');
    END;
  `);

  db.exec('BEGIN');
  assert.throws(() => ensureToolErrorsFtsReady(db), /injected backfill failure/);
  db.exec('ROLLBACK');

  assert.equal(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(TOOL_ERRORS_FTS_READY_MARKER), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_errors_fts').get().n, 0);

  // Remove injected fault; next run heals cleanly.
  db.exec('DROP TRIGGER temp.fail_marker_once');
  db.exec('BEGIN');
  assert.equal(ensureToolErrorsFtsReady(db), true);
  db.exec('COMMIT');

  assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(TOOL_ERRORS_FTS_READY_MARKER));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'RECOVERABLE_ERR_TOKEN'").get().n, 1);
  assert.equal(ensureToolErrorsFtsReady(db), false);
  db.close();
});

test('fresh daemon ownership keeps passive CLI read-only when tool_errors_fts is absent', () => {
  const home = makeTempDir('obelisk-tool-err-daemon-');
  const obeliskDir = join(home, '.obelisk');
  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  mkdirSync(obeliskDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.exec('DROP TRIGGER tool_errors_fts_ai; DROP TRIGGER tool_errors_fts_ad; DROP TRIGGER tool_errors_fts_au; DROP TABLE tool_errors_fts;');
  db.prepare("INSERT INTO sessions (id, title, source) VALUES ('s-d', 'Daemon owned', 'claude')").run();
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)')
    .run('__app_heartbeat__', Date.now());
  db.close();

  const queryPath = join(home, 'query.mjs');
  writeFileSync(queryPath, "return { tables: help('tables'), sessions: sessions() };");
  const res = runCli(['--query', queryPath], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout);
  assert.equal(out.tables.includes('tool_errors_fts'), false, 'help(tables) reports only tables present in the DB');
  assert.equal(out.sessions.length, 1);

  const check = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(
    check.prepare("SELECT name FROM sqlite_master WHERE name = 'tool_errors_fts'").get(),
    undefined,
    'passive CLI must not create tool_errors_fts while a fresh daemon owns writes',
  );
  assert.equal(check.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(TOOL_ERRORS_FTS_READY_MARKER), undefined);
  check.close();
});

test('createQueryApi exposes tool_errors_fts only when present in schema', () => {
  const db = freshDb();
  const api = createQueryApi(db);
  assert.ok(api.help('tables').includes('tool_errors_fts'));
  assert.deepEqual(api.help('table:tool_errors_fts').columns.map(c => c.name), ['tool_use_id', 'session_id', 'content']);
  db.close();
});

test('recent-build debounce upgrades and backfills missing tool_errors_fts when no daemon owns writes', () => {
  const home = makeTempDir('obelisk-tool-err-debounce-');
  const obeliskDir = join(home, '.obelisk');
  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  mkdirSync(obeliskDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.exec('DROP TRIGGER tool_errors_fts_ai; DROP TRIGGER tool_errors_fts_ad; DROP TRIGGER tool_errors_fts_au; DROP TABLE tool_errors_fts;');
  db.prepare("INSERT INTO sessions (id, title, project, source) VALUES ('s-deb', 'Recent build', '-p', 'claude')").run();
  db.prepare("INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, visibility, is_meta) VALUES ('m-deb', 's-deb', 'user', '2026-09-01T10:00:00Z', 'user', '', 'tool_result', 'visible', 0)").run();
  db.prepare("INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES ('tu-deb', 'm-deb', 's-deb', 'DEBOUNCE_UPGRADE_ERR', 1)").run();
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)')
    .run('__last_build__', Date.now());
  db.close();

  const queryPath = join(home, 'query.mjs');
  writeFileSync(queryPath, "return sql(\"SELECT tool_use_id FROM tool_errors_fts WHERE tool_errors_fts MATCH 'DEBOUNCE_UPGRADE_ERR'\");");
  const startedAt = Date.now();
  const res = runCli(['--query', queryPath], { home });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.deepEqual(JSON.parse(res.stdout), [{ tool_use_id: 'tu-deb' }]);
  assert.ok(elapsedMs < 3500, `expected immediate schema upgrade without 4s nonce poll stall, took ${elapsedMs}ms`);

  const check = new DatabaseSync(dbPath, { readOnly: true });
  assert.ok(check.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(TOOL_ERRORS_FTS_READY_MARKER));
  check.close();
});

test('fresh daemon ownership reports schema-upgrade block when querying absent tool_errors_fts', () => {
  const home = makeTempDir('obelisk-tool-err-daemon-query-');
  const obeliskDir = join(home, '.obelisk');
  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  mkdirSync(obeliskDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.exec('DROP TRIGGER tool_errors_fts_ai; DROP TRIGGER tool_errors_fts_ad; DROP TRIGGER tool_errors_fts_au; DROP TABLE tool_errors_fts;');
  db.prepare("INSERT INTO sessions (id, title, source) VALUES ('s-dq', 'Daemon owned', 'claude')").run();
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)')
    .run('__app_heartbeat__', Date.now());
  db.close();

  const queryPath = join(home, 'query.mjs');
  writeFileSync(queryPath, "return sql(\"SELECT tool_use_id FROM tool_errors_fts WHERE tool_errors_fts MATCH 'x'\");");
  const res = runCli(['--query', queryPath], { home });
  assert.equal(res.status, 1);
  assert.match(JSON.parse(res.stdout).error, /schema upgrade is blocked by daemon_active/i);

  const check = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name = 'tool_errors_fts'").get(), undefined);
  assert.equal(check.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(TOOL_ERRORS_FTS_READY_MARKER), undefined);
  check.close();
});

test('ensureReadableSchema upgrades and backfills tool_errors_fts when unreadable settings skip index refresh', () => {
  const home = makeTempDir('obelisk-tool-err-settings-');
  const obeliskDir = join(home, '.obelisk');
  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  mkdirSync(obeliskDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.exec('DROP TRIGGER tool_errors_fts_ai; DROP TRIGGER tool_errors_fts_ad; DROP TRIGGER tool_errors_fts_au; DROP TABLE tool_errors_fts;');
  db.prepare("INSERT INTO sessions (id, title, project, source) VALUES ('s-set', 'Corrupt settings', '-p', 'claude')").run();
  db.prepare("INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, visibility, is_meta) VALUES ('m-set', 's-set', 'user', '2026-09-01T10:00:00Z', 'user', '', 'tool_result', 'visible', 0)").run();
  db.prepare("INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES ('tu-set', 'm-set', 's-set', 'SETTINGS_FALLBACK_ERR', 1)").run();
  db.close();
  writeFileSync(join(obeliskDir, 'settings.json'), '{corrupt');

  const queryPath = join(home, 'query.mjs');
  writeFileSync(queryPath, "return sql(\"SELECT tool_use_id FROM tool_errors_fts WHERE tool_errors_fts MATCH 'SETTINGS_FALLBACK_ERR'\");");
  const res = runCli(['--query', queryPath], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stderr, /index refresh skipped/i);
  assert.deepEqual(JSON.parse(res.stdout), [{ tool_use_id: 'tu-set' }]);

  const check = new DatabaseSync(dbPath, { readOnly: true });
  assert.ok(check.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(TOOL_ERRORS_FTS_READY_MARKER));
  check.close();
});

test('tool_errors_fts_au skips non-FTS column updates while tracking rowid and FTS column changes on both bindings', () => {
  for (const [driverName, openMem] of [
    ['node:sqlite', () => new DatabaseSync(':memory:')],
    ['better-sqlite3', () => new BetterSqlite(':memory:')],
  ]) {
    const db = openMem();
    db.exec(SCHEMA);
    db.prepare("INSERT INTO sessions (id, title, source) VALUES ('s-guard', 'Guard', 'claude')").run();
    db.prepare("INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, file_path, is_error) VALUES ('tu-guard', 'm1', 's-guard', 'GUARD_ORIGINAL_ERR', NULL, 1)").run();
    const rowid = db.prepare("SELECT rowid FROM tool_results WHERE tool_use_id = 'tu-guard'").get().rowid;

    // Replace the indexed FTS text with a sentinel at the same rowid so we can
    // observe whether an UPDATE fires tool_errors_fts_au.
    db.prepare('DELETE FROM tool_errors_fts WHERE rowid = ?').run(rowid);
    db.prepare("INSERT INTO tool_errors_fts(rowid, tool_use_id, session_id, content) VALUES (?, 'tu-guard', 's-guard', 'SENTINEL_UNTOUCHED')").run(rowid);

    // Non-FTS column updates and no-op updates must not fire tool_errors_fts_au.
    db.prepare("UPDATE tool_results SET file_path = '/src/a.ts', message_uuid = 'm2' WHERE tool_use_id = 'tu-guard'").run();
    db.prepare("UPDATE tool_results SET is_error = is_error WHERE tool_use_id = 'tu-guard'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'SENTINEL_UNTOUCHED'").get().n, 1, `${driverName}: non-FTS update must not churn FTS`);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'GUARD_ORIGINAL_ERR'").get().n, 0, `${driverName}: non-FTS update must not reinsert`);

    // Rowid updates MUST fire tool_errors_fts_au and move the entry.
    db.prepare("UPDATE tool_results SET rowid = 42 WHERE tool_use_id = 'tu-guard'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tool_errors_fts WHERE tool_errors_fts MATCH 'SENTINEL_UNTOUCHED'").get().n, 0, `${driverName}: rowid change must retract old entry`);
    const moved = db.prepare("SELECT rowid, tool_use_id, session_id FROM tool_errors_fts WHERE tool_errors_fts MATCH 'GUARD_ORIGINAL_ERR'").all();
    assert.deepEqual(moved.map(r => ({ ...r })), [{ rowid: 42, tool_use_id: 'tu-guard', session_id: 's-guard' }], driverName);

    // tool_use_id / session_id rewrites (e.g. Claude root migration) MUST update FTS metadata.
    db.prepare("UPDATE tool_results SET tool_use_id = 'tu-renamed', session_id = 's-renamed' WHERE rowid = 42").run();
    const renamed = db.prepare("SELECT rowid, tool_use_id, session_id FROM tool_errors_fts WHERE tool_errors_fts MATCH 'GUARD_ORIGINAL_ERR'").all();
    assert.deepEqual(renamed.map(r => ({ ...r })), [{ rowid: 42, tool_use_id: 'tu-renamed', session_id: 's-renamed' }], driverName);

    db.close();
  }
});
