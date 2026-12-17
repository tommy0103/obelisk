// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, appendFileSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { makeTempDir } from './temp-dirs.mjs';

const require = createRequire(import.meta.url);
import { buildIndex } from '../app/src/main/indexer.ts';
import { CLAUDE_CANONICAL_TRANSCRIPT_MARKER } from '../packages/core/src/providers/claude.ts';
const { DatabaseSync } = require('node:sqlite');

class TestDatabase {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
  }

  pragma(statement) {
    this.db.exec(`PRAGMA ${statement}`);
  }

  exec(sql) {
    return this.db.exec(sql);
  }

  prepare(sql) {
    return this.db.prepare(sql);
  }

  close() {
    return this.db.close();
  }
}

test('app indexer records build success without claiming daemon ownership', () => {
  const home = makeTempDir('obelisk-app-indexer-');
  const claudeDir = join(home, '.claude');
  const projectDir = join(claudeDir, 'projects', '-tmp-obelisk-app');
  mkdirSync(projectDir, { recursive: true });
  const sessionId = 'session-app-1';
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      uuid: 'msg-app-1',
      type: 'user',
      timestamp: '2026-06-13T10:00:00Z',
      cwd: '/tmp/obelisk-app',
      message: { role: 'user', content: [{ type: 'text', text: 'hello from app indexer' }] },
    }),
    '',
  ].join('\n'));

  const dbPath = join(claudeDir, 'obelisk.sqlite');
  const firstBuild = buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const db = new TestDatabase(dbPath);
  assert.equal(db.prepare('SELECT text FROM messages WHERE uuid=?').get('msg-app-1').text, 'hello from app indexer');
  assert.deepEqual(firstBuild.affectedSessionIds, [sessionId]);
  assert.equal(firstBuild.ftsRebuilt, true);
  assert.equal(db.prepare("SELECT uuid FROM messages_fts WHERE messages_fts MATCH 'hello'").get().uuid, 'msg-app-1');
  assert.equal(db.prepare("SELECT jsonl_path FROM index_state WHERE jsonl_path='__app_heartbeat__'").get(), undefined);
  assert.equal(db.prepare("SELECT jsonl_path FROM index_state WHERE jsonl_path='__app_last_successful_build__'").get().jsonl_path, '__app_last_successful_build__');
  assert.equal(db.prepare('SELECT project_path FROM sessions WHERE id=?').get(sessionId).project_path, normalize('/tmp/obelisk-app'));
  db.prepare('UPDATE sessions SET project_path=? WHERE id=?').run('/tmp/stale-affected', sessionId);
  db.prepare('INSERT INTO sessions (id,project,project_path,source) VALUES (?,?,?,?)')
    .run('session-app-unaffected', '-tmp-unaffected', '/tmp/stale-unaffected', 'claude');
  db.prepare(`
    INSERT INTO messages (uuid,session_id,type,timestamp,role,text,content_type,cwd,source)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(
    'msg-app-unaffected', 'session-app-unaffected', 'user', '2026-06-13T09:00:00Z',
    'user', 'unrelated session', 'text', '/tmp/unaffected', 'claude',
  );
  db.close();

  appendFileSync(jsonlPath, [
    JSON.stringify({
      uuid: 'msg-app-2',
      type: 'assistant',
      timestamp: '2026-06-13T10:01:00Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'companion view updated quickly' }] },
    }),
    '',
  ].join('\n'));
  const nextMtime = new Date(Date.now() + 2000);
  utimesSync(jsonlPath, nextMtime, nextMtime);

  const secondBuild = buildIndex({
    claudeDir,
    dbPath,
    DatabaseImpl: TestDatabase,
    changedPaths: [`-tmp-obelisk-app/${sessionId}.jsonl`],
  });
  assert.deepEqual(secondBuild.affectedSessionIds, [sessionId]);
  assert.equal(secondBuild.ftsRebuilt, false);

  const db2 = new TestDatabase(dbPath);
  assert.equal(db2.prepare("SELECT uuid FROM messages_fts WHERE messages_fts MATCH 'companion'").get().uuid, 'msg-app-2');
  assert.equal(db2.prepare('SELECT message_count FROM sessions WHERE id=?').get(sessionId).message_count, 2);
  assert.equal(
    db2.prepare('SELECT project_path FROM sessions WHERE id=?').get(sessionId).project_path,
    '/tmp/stale-affected',
    'ordinary incremental refresh preserves an already-resolved project root',
  );
  assert.equal(
    db2.prepare('SELECT project_path FROM sessions WHERE id=?').get('session-app-unaffected').project_path,
    '/tmp/stale-unaffected',
  );
  db2.close();

  const unresolvedDb = new TestDatabase(dbPath);
  unresolvedDb.prepare('UPDATE sessions SET project_path=NULL WHERE id=?').run('session-app-unaffected');
  unresolvedDb.close();

  buildIndex({
    claudeDir,
    dbPath,
    DatabaseImpl: TestDatabase,
    changedPaths: [],
    retrySessionIds: ['session-app-unaffected'],
  });

  const retryDb = new TestDatabase(dbPath);
  assert.equal(
    retryDb.prepare('SELECT project_path FROM sessions WHERE id=?').get('session-app-unaffected').project_path,
    normalize('/tmp/unaffected'),
  );
  retryDb.prepare('UPDATE sessions SET project_path=? WHERE id=?')
    .run('/tmp/stale-unaffected', 'session-app-unaffected');
  retryDb.close();

  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });
  const repairedDb = new TestDatabase(dbPath);
  assert.equal(
    repairedDb.prepare('SELECT project_path FROM sessions WHERE id=?').get('session-app-unaffected').project_path,
    '/tmp/stale-unaffected',
    'ordinary full-inventory refresh preserves an already-resolved project root',
  );
  repairedDb.close();
});

test('app indexer refreshes unchanged Claude usage when input token semantics change', () => {
  const home = makeTempDir('obelisk-app-indexer-token-semantics-');
  const claudeDir = join(home, '.claude');
  const projectDir = join(claudeDir, 'projects', '-tmp-obelisk-app');
  mkdirSync(projectDir, { recursive: true });
  const sessionId = 'session-token-semantics-1';
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      uuid: 'msg-token-semantics-1',
      type: 'assistant',
      timestamp: '2026-06-13T10:00:00Z',
      cwd: '/tmp/obelisk-app',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'cached response' }],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 30,
        },
      },
    }),
    '',
  ].join('\n'));

  const dbPath = join(claudeDir, 'obelisk.sqlite');
  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const stale = new TestDatabase(dbPath);
  stale.prepare('UPDATE messages SET input_tokens = 10 WHERE uuid = ?').run('msg-token-semantics-1');
  stale.prepare('DELETE FROM index_state WHERE jsonl_path = ?')
    .run(CLAUDE_CANONICAL_TRANSCRIPT_MARKER);
  stale.close();

  buildIndex({
    claudeDir,
    dbPath,
    DatabaseImpl: TestDatabase,
    changedPaths: [`-tmp-obelisk-app/${sessionId}.jsonl`],
  });

  const refreshed = new TestDatabase(dbPath);
  assert.equal(
    refreshed.prepare('SELECT input_tokens FROM messages WHERE uuid = ?').get('msg-token-semantics-1').input_tokens,
    60,
  );
  assert.ok(
    refreshed.prepare('SELECT jsonl_path FROM index_state WHERE jsonl_path = ?')
      .get(CLAUDE_CANONICAL_TRANSCRIPT_MARKER),
  );
  refreshed.close();
});

test('app indexer replays unchanged Claude transcripts when custom-title indexing becomes available', () => {
  const home = makeTempDir('obelisk-app-indexer-custom-title-');
  const claudeDir = join(home, '.claude');
  const projectDir = join(claudeDir, 'projects', '-tmp-obelisk-app');
  mkdirSync(projectDir, { recursive: true });
  const sessionId = 'session-custom-title-1';
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      type: 'custom-title',
      customTitle: 'Desktop generated title',
      sessionId,
    }),
    JSON.stringify({
      uuid: 'msg-custom-title-1',
      type: 'user',
      timestamp: '2026-06-13T10:00:00Z',
      cwd: '/tmp/obelisk-app',
      message: { role: 'user', content: 'hello from a titled session' },
    }),
    '',
  ].join('\n'));

  const dbPath = join(claudeDir, 'obelisk.sqlite');
  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const stale = new TestDatabase(dbPath);
  stale.prepare('UPDATE sessions SET title = NULL WHERE id = ?').run(sessionId);
  stale.prepare('DELETE FROM index_state WHERE jsonl_path = ?')
    .run(CLAUDE_CANONICAL_TRANSCRIPT_MARKER);
  stale.prepare(
    'INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, 0, 0)',
  ).run('__claude_canonical_transcript_v2__');
  stale.close();

  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const refreshed = new TestDatabase(dbPath);
  assert.equal(
    refreshed.prepare('SELECT title FROM sessions WHERE id = ?').get(sessionId).title,
    'Desktop generated title',
  );
  assert.ok(
    refreshed.prepare('SELECT jsonl_path FROM index_state WHERE jsonl_path = ?')
      .get(CLAUDE_CANONICAL_TRANSCRIPT_MARKER),
  );
  refreshed.close();
});

test('force rebuild ignores stale JSONL index_state rows after session tables were cleared', () => {
  const home = makeTempDir('obelisk-app-indexer-force-');
  const claudeDir = join(home, '.claude');
  const projectDir = join(claudeDir, 'projects', '-tmp-obelisk-app');
  mkdirSync(projectDir, { recursive: true });
  const sessionId = 'session-force-1';
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      uuid: 'msg-force-1',
      type: 'user',
      timestamp: '2026-06-13T10:00:00Z',
      cwd: '/tmp/obelisk-app',
      message: { role: 'user', content: [{ type: 'text', text: 'force rebuild should not trust stale state' }] },
    }),
    '',
  ].join('\n'));

  const dbPath = join(claudeDir, 'obelisk.sqlite');
  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const broken = new TestDatabase(dbPath);
  assert.equal(broken.prepare('SELECT COUNT(*) AS c FROM index_state WHERE jsonl_path = ?').get(jsonlPath).c, 1);
  broken.prepare('DELETE FROM messages').run();
  broken.prepare('DELETE FROM sessions').run();
  broken.close();

  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase, force: true });

  const db = new TestDatabase(dbPath);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 1);
  assert.equal(db.prepare('SELECT text FROM messages WHERE uuid=?').get('msg-force-1').text, 'force rebuild should not trust stale state');
  db.close();
});

test('force rebuild bypasses stale message FTS delete triggers', () => {
  const home = makeTempDir('obelisk-app-indexer-force-fts-');
  const claudeDir = join(home, '.claude');
  const projectDir = join(claudeDir, 'projects', '-tmp-obelisk-app');
  mkdirSync(projectDir, { recursive: true });
  const sessionId = 'session-force-fts-1';
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      uuid: 'msg-force-fts-1',
      type: 'user',
      timestamp: '2026-06-13T10:00:00Z',
      cwd: '/tmp/obelisk-app',
      message: { role: 'user', content: [{ type: 'text', text: 'force rebuild should bulk clear without old fts deletes' }] },
    }),
    '',
  ].join('\n'));

  const dbPath = join(claudeDir, 'obelisk.sqlite');
  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const trapped = new TestDatabase(dbPath);
  trapped.exec('DROP TRIGGER messages_fts_ad');
  trapped.exec(`
    CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
      SELECT RAISE(FAIL, 'message FTS delete trigger fired during force rebuild');
    END;
  `);
  trapped.close();

  assert.doesNotThrow(() => {
    buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase, force: true });
  });

  const db = new TestDatabase(dbPath);
  assert.equal(db.prepare('SELECT text FROM messages WHERE uuid=?').get('msg-force-fts-1').text, 'force rebuild should bulk clear without old fts deletes');
  assert.equal(db.prepare("SELECT uuid FROM messages_fts WHERE messages_fts MATCH 'bulk'").get().uuid, 'msg-force-fts-1');
  const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='messages_fts_ad'").get();
  assert.match(trigger.sql, /INSERT INTO messages_fts/);
  db.close();
});

test('force rebuild into a new database preserves existing memories', () => {
  const home = makeTempDir('obelisk-app-indexer-force-preserve-');
  const claudeDir = join(home, '.claude');
  const projectDir = join(claudeDir, 'projects', '-tmp-obelisk-app');
  mkdirSync(projectDir, { recursive: true });
  const sessionId = 'session-force-preserve-1';
  writeFileSync(join(projectDir, `${sessionId}.jsonl`), [
    JSON.stringify({
      uuid: 'msg-force-preserve-1',
      type: 'user',
      timestamp: '2026-06-13T10:00:00Z',
      cwd: '/tmp/obelisk-app',
      message: { role: 'user', content: [{ type: 'text', text: 'force rebuild should preserve memories' }] },
    }),
    '',
  ].join('\n'));

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const tempDbPath = join(home, '.obelisk', 'obelisk.rebuild.tmp');
  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const sourceDb = new TestDatabase(dbPath);
  sourceDb.prepare(`
    INSERT INTO memories (id,session_id,project,message_start,message_end,path,anchors,summary,created_at,deleted_at,deleted_reason)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    'mem-preserve-1',
    sessionId,
    '-tmp-obelisk-app',
    'msg-force-preserve-1',
    'msg-force-preserve-1',
    '/tmp/obelisk-app/notes.md',
    '[]',
    'Decision: preserve memories when rebuilding the session index.',
    '2026-06-13T10:05:00Z',
    null,
    null,
  );
  sourceDb.close();

  buildIndex({
    claudeDir,
    dbPath: tempDbPath,
    DatabaseImpl: TestDatabase,
    force: true,
    preserveDbPath: dbPath,
  });

  const db = new TestDatabase(tempDbPath);
  const memory = db.prepare('SELECT id, summary FROM memories WHERE id=?').get('mem-preserve-1');
  assert.equal(memory.summary, 'Decision: preserve memories when rebuilding the session index.');
  assert.equal(db.prepare("SELECT id FROM memories_fts WHERE memories_fts MATCH 'preserve'").get().id, 'mem-preserve-1');
  assert.equal(db.prepare('SELECT text FROM messages WHERE uuid=?').get('msg-force-preserve-1').text, 'force rebuild should preserve memories');
  db.close();
});

test('app indexer reports changed workflow JSON as an affected session', () => {
  const home = makeTempDir('obelisk-app-indexer-workflow-');
  const claudeDir = join(home, '.claude');
  const project = '-tmp-obelisk-app';
  const sessionId = 'session-workflow-1';
  const projectDir = join(claudeDir, 'projects', project);
  const workflowDir = join(projectDir, sessionId, 'workflows');
  mkdirSync(workflowDir, { recursive: true });
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      uuid: 'msg-workflow-1',
      type: 'user',
      timestamp: '2026-06-13T10:00:00Z',
      cwd: '/tmp/obelisk-app',
      message: { role: 'user', content: [{ type: 'text', text: 'start workflow' }] },
    }),
    '',
  ].join('\n'));

  const dbPath = join(claudeDir, 'obelisk.sqlite');
  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const workflowPath = join(workflowDir, 'run-1.json');
  writeFileSync(workflowPath, JSON.stringify({
    runId: 'run-1',
    timestamp: '2026-06-13T10:01:00Z',
    workflowName: 'review',
  }));

  const result = buildIndex({
    claudeDir,
    dbPath,
    DatabaseImpl: TestDatabase,
    changedPaths: [`${project}/${sessionId}/workflows/run-1.json`],
  });

  assert.deepEqual(result.affectedSessionIds, [sessionId]);
});

test('app indexer marks UI-fallback control messages as meta at ingest time', () => {
  const home = makeTempDir('obelisk-app-indexer-meta-');
  const claudeDir = join(home, '.claude');
  const projectDir = join(claudeDir, 'projects', '-tmp-obelisk-app');
  mkdirSync(projectDir, { recursive: true });
  const sessionId = 'session-meta-1';
  const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      uuid: 'msg-meta-system-reminder',
      type: 'user',
      timestamp: '2026-06-13T10:00:00Z',
      message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>Keep answers concise</system-reminder>' }] },
    }),
    JSON.stringify({
      uuid: 'msg-meta-local-command',
      type: 'user',
      timestamp: '2026-06-13T10:01:00Z',
      message: { role: 'user', content: [{ type: 'text', text: '<local-command>git status</local-command>' }] },
    }),
    JSON.stringify({
      uuid: 'msg-meta-normal',
      type: 'user',
      timestamp: '2026-06-13T10:02:00Z',
      message: { role: 'user', content: [{ type: 'text', text: 'normal user request' }] },
    }),
    '',
  ].join('\n'));

  const dbPath = join(claudeDir, 'obelisk.sqlite');
  buildIndex({ claudeDir, dbPath, DatabaseImpl: TestDatabase });

  const db = new TestDatabase(dbPath);
  assert.equal(db.prepare('SELECT is_meta FROM messages WHERE uuid=?').get('msg-meta-system-reminder').is_meta, 1);
  assert.equal(db.prepare('SELECT is_meta FROM messages WHERE uuid=?').get('msg-meta-local-command').is_meta, 1);
  assert.equal(db.prepare('SELECT is_meta FROM messages WHERE uuid=?').get('msg-meta-normal').is_meta, 0);
  db.close();
});

test('app indexer loads Codex root sessions into the shared schema', () => {
  const home = makeTempDir('obelisk-app-indexer-codex-');
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  const codexSessionDir = join(codexDir, 'sessions', '2026', '06', '15');
  mkdirSync(join(claudeDir, 'projects'), { recursive: true });
  mkdirSync(codexSessionDir, { recursive: true });

  const codexId = '019ec6ee-cebd-7431-9c93-ceec89a98a5f';
  const jsonlPath = join(codexSessionDir, `rollout-2026-06-15T00-19-59-${codexId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      timestamp: '2026-06-14T16:19:59.842Z',
      type: 'session_meta',
      payload: {
        id: codexId,
        timestamp: '2026-06-14T16:19:59.842Z',
        cwd: '/tmp/obelisk-app',
        cli_version: '0.135.0-alpha.1',
        originator: 'Codex Desktop',
        source: 'vscode',
        thread_source: 'user',
        git: { branch: 'feat/codex' },
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:00.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'codex user asks for indexing', images: [], local_images: [], text_elements: [] },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:01.000Z',
      type: 'event_msg',
      payload: { type: 'agent_message', phase: 'final_answer', message: 'codex assistant replies' },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:02.000Z',
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'call_codex_1', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:03.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'call_codex_1', output: '/tmp/obelisk-app' },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:04.000Z',
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        completed_at: 1781454004,
        duration_ms: 4321,
        turn_id: 'turn-1',
        last_agent_message: 'codex assistant replies',
      },
    }),
    '',
  ].join('\n'));

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const result = buildIndex({ claudeDir, codexDir, dbPath, DatabaseImpl: TestDatabase });

  const db = new TestDatabase(dbPath);
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(`codex:${codexId}`);
  assert.equal(session.source, 'codex');
  assert.equal(session.project, '-tmp-obelisk-app');
  assert.equal(session.project_path, normalize('/tmp/obelisk-app'));
  assert.equal(session.git_branch, 'feat/codex');
  assert.equal(session.version, '0.135.0-alpha.1');
  assert.equal(session.message_count, 3);
  assert.deepEqual(result.affectedSessionIds, [`codex:${codexId}`]);

  const messages = db.prepare('SELECT role, text, source, content_type, turn_duration_ms FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(`codex:${codexId}`);
  assert.deepEqual(messages.map(m => [m.role, m.text, m.source, m.content_type]), [
    ['user', 'codex user asks for indexing', 'codex', 'text'],
    ['assistant', 'codex assistant replies', 'codex', 'text'],
    ['assistant', null, 'codex', 'tool_use'],
  ]);
  assert.equal(messages[1].turn_duration_ms, 4321);

  const toolId = `codex:${codexId}:call_codex_1`;
  const tool = db.prepare('SELECT * FROM tool_calls WHERE id=?').get(toolId);
  assert.equal(tool.session_id, `codex:${codexId}`);
  assert.equal(tool.name, 'exec_command');
  assert.equal(tool.message_uuid, `codex:${codexId}:000004`);
  const toolResult = db.prepare('SELECT message_uuid, content FROM tool_results WHERE tool_use_id=?').get(toolId);
  assert.equal(toolResult.message_uuid, `codex:${codexId}:000004`);
  assert.equal(toolResult.content, '/tmp/obelisk-app');
  db.close();
});

test('app indexer accepts Codex changed paths relative to the sessions directory', () => {
  const home = makeTempDir('obelisk-app-indexer-codex-sessions-change-');
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  const codexSessionDir = join(codexDir, 'sessions', '2026', '06', '15');
  mkdirSync(join(claudeDir, 'projects'), { recursive: true });
  mkdirSync(codexSessionDir, { recursive: true });

  const codexId = '019ec6ee-cebd-7431-9c93-ceec89a98a5f';
  const filename = `rollout-2026-06-15T00-19-59-${codexId}.jsonl`;
  writeFileSync(join(codexSessionDir, filename), [
    JSON.stringify({
      timestamp: '2026-06-14T16:19:59.842Z',
      type: 'session_meta',
      payload: {
        id: codexId,
        timestamp: '2026-06-14T16:19:59.842Z',
        cwd: '/tmp/obelisk-app',
        cli_version: '0.135.0-alpha.1',
        thread_source: 'user',
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:00.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'sessions-relative codex change', images: [], local_images: [], text_elements: [] },
    }),
    '',
  ].join('\n'));

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const result = buildIndex({
    claudeDir,
    codexDir,
    dbPath,
    DatabaseImpl: TestDatabase,
    changedPaths: [join('2026', '06', '15', filename)],
  });

  const db = new TestDatabase(dbPath);
  assert.deepEqual(result.affectedSessionIds, [`codex:${codexId}`]);
  assert.equal(
    db.prepare('SELECT text FROM messages WHERE session_id=?').get(`codex:${codexId}`).text,
    'sessions-relative codex change',
  );
  db.close();
});

// A changedPaths report must re-plan the file even when the cursor could not
// prove it changed — this is the path watchers actually use. (Exact
// matching-signature precedence is covered by the discovery unit tests; a
// real rewrite always moves ctime, so this end-to-end case verifies the
// database converges through the changedPaths path.)
test('app indexer re-plans a Codex file reported via changedPaths and updates the database', () => {
  const home = makeTempDir('obelisk-app-indexer-codex-changedpath-mtime-');
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  const codexSessionDir = join(codexDir, 'sessions', '2026', '06', '15');
  mkdirSync(join(claudeDir, 'projects'), { recursive: true });
  mkdirSync(codexSessionDir, { recursive: true });

  const codexId = '019ec6ee-cebd-7431-9c93-ceec89a98a60';
  const filename = `rollout-2026-06-15T00-19-59-${codexId}.jsonl`;
  const jsonlPath = join(codexSessionDir, filename);
  const rollout = (message) => [
    JSON.stringify({
      timestamp: '2026-06-14T16:19:59.842Z',
      type: 'session_meta',
      payload: {
        id: codexId,
        timestamp: '2026-06-14T16:19:59.842Z',
        cwd: '/tmp/obelisk-app',
        cli_version: '0.135.0-alpha.1',
        thread_source: 'user',
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:00.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message, images: [], local_images: [], text_elements: [] },
    }),
    '',
  ].join('\n');

  // 'alpha' and 'omega' are equal length, and the rewrite is forced back to
  // the original mtime, so the mtime+size legs alone could not catch it.
  writeFileSync(jsonlPath, rollout('codex alpha value'));
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  buildIndex({ claudeDir, codexDir, dbPath, DatabaseImpl: TestDatabase });

  const orig = statSync(jsonlPath).mtimeMs / 1000;
  writeFileSync(jsonlPath, rollout('codex omega value'));
  utimesSync(jsonlPath, orig, orig);

  buildIndex({
    claudeDir,
    codexDir,
    dbPath,
    DatabaseImpl: TestDatabase,
    reason: 'reconcile',
    changedPaths: [join('2026', '06', '15', filename)],
  });

  const db = new TestDatabase(dbPath);
  assert.equal(
    db.prepare('SELECT text FROM messages WHERE session_id=?').get(`codex:${codexId}`).text,
    'codex omega value',
  );
  db.close();
});

test('app indexer uses Codex response_item messages only when no visible event message exists', () => {
  const home = makeTempDir('obelisk-app-indexer-codex-response-message-');
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  const codexSessionDir = join(codexDir, 'sessions', '2026', '06', '15');
  mkdirSync(join(claudeDir, 'projects'), { recursive: true });
  mkdirSync(codexSessionDir, { recursive: true });

  const codexId = '019ec6ee-cebd-7431-9c93-ceec89a98a5f';
  writeFileSync(join(codexSessionDir, `rollout-2026-06-15T00-19-59-${codexId}.jsonl`), [
    JSON.stringify({
      timestamp: '2026-06-14T16:19:59.842Z',
      type: 'session_meta',
      payload: {
        id: codexId,
        timestamp: '2026-06-14T16:19:59.842Z',
        cwd: '/tmp/obelisk-app',
        cli_version: '0.135.0-alpha.1',
        source: 'vscode',
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'developer context should not be indexed' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:01.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'assistant fallback message' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:02.000Z',
      type: 'event_msg',
      payload: { type: 'agent_message', phase: 'final_answer', message: 'assistant event message' },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:03.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'assistant event message' }],
      },
    }),
    '',
  ].join('\n'));

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  buildIndex({ claudeDir, codexDir, dbPath, DatabaseImpl: TestDatabase });

  const db = new TestDatabase(dbPath);
  const rows = db.prepare('SELECT text FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(`codex:${codexId}`);
  assert.deepEqual(rows.map(row => row.text), [
    'assistant fallback message',
    'assistant event message',
  ]);
  db.close();
});

test('app indexer skips Codex guardian review threads', () => {
  const home = makeTempDir('obelisk-app-indexer-codex-guardian-');
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  const codexSessionDir = join(codexDir, 'sessions', '2026', '06', '15');
  mkdirSync(join(claudeDir, 'projects'), { recursive: true });
  mkdirSync(codexSessionDir, { recursive: true });

  const guardianId = '019ed5c4-8d52-7bc0-91f3-447a15e987d1';
  writeFileSync(join(codexSessionDir, `rollout-2026-06-15T02-12-00-${guardianId}.jsonl`), [
    JSON.stringify({
      timestamp: '2026-06-14T18:12:00.000Z',
      type: 'session_meta',
      payload: {
        id: guardianId,
        timestamp: '2026-06-14T18:12:00.000Z',
        cwd: '/tmp/obelisk-app',
        cli_version: '0.135.0-alpha.1',
        thread_source: 'subagent',
        source: { subagent: { other: 'guardian' } },
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T18:12:01.000Z',
      type: 'turn_context',
      payload: { cwd: '/tmp/obelisk-app', model: 'codex-auto-review' },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T18:12:02.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'approval guardian prompt', images: [], local_images: [], text_elements: [] },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T18:12:03.000Z',
      type: 'event_msg',
      payload: { type: 'agent_message', phase: 'final_answer', message: '{"outcome":"allow"}' },
    }),
    '',
  ].join('\n'));

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const result = buildIndex({ claudeDir, codexDir, dbPath, DatabaseImpl: TestDatabase });

  const db = new TestDatabase(dbPath);
  assert.deepEqual(result.affectedSessionIds, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE id=?').get(`codex:${guardianId}`).c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id=?').get(`codex:${guardianId}`).c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM subagents WHERE agent_id=?').get(`codex:${guardianId}`).c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM messages_fts WHERE messages_fts MATCH 'approval'").get().c, 0);
  db.close();
});

test('app indexer retracts stale Codex guardian rows via the marker-driven replay', () => {
  const home = makeTempDir('obelisk-app-indexer-codex-guardian-stale-');
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  const codexSessionDir = join(codexDir, 'sessions', '2026', '06', '15');
  mkdirSync(join(claudeDir, 'projects'), { recursive: true });
  mkdirSync(codexSessionDir, { recursive: true });

  const guardianId = '019ed5c4-8d52-7bc0-91f3-447a15e987d1';
  const guardianSessionId = `codex:${guardianId}`;
  const jsonlPath = join(codexSessionDir, `rollout-2026-06-15T02-12-00-${guardianId}.jsonl`);
  writeFileSync(jsonlPath, [
    JSON.stringify({
      timestamp: '2026-06-14T18:12:00.000Z',
      type: 'session_meta',
      payload: {
        id: guardianId,
        timestamp: '2026-06-14T18:12:00.000Z',
        cwd: '/tmp/obelisk-app',
        cli_version: '0.135.0-alpha.1',
        thread_source: 'subagent',
        source: { subagent: { other: 'guardian' } },
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T18:12:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'stale approval guardian prompt', images: [], local_images: [], text_elements: [] },
    }),
    '',
  ].join('\n'));

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  buildIndex({ claudeDir, codexDir: join(home, 'empty-codex'), dbPath, DatabaseImpl: TestDatabase });

  const db = new TestDatabase(dbPath);
  db.prepare('INSERT INTO sessions (id,jsonl_path,source,message_count) VALUES (?,?,?,?)').run(guardianSessionId, jsonlPath, 'codex', 1);
  db.prepare('INSERT INTO messages (uuid,session_id,type,timestamp,role,text,content_type,source) VALUES (?,?,?,?,?,?,?,?)')
    .run(`${guardianSessionId}:000002`, guardianSessionId, 'user', '2026-06-14T18:12:01.000Z', 'user', 'stale approval guardian prompt', 'text', 'codex');
  db.prepare('INSERT INTO tool_calls (id,message_uuid,session_id,name,input_json,file_path) VALUES (?,?,?,?,?,?)')
    .run('codex:call_guardian', `${guardianSessionId}:000002`, guardianSessionId, 'exec_command', '{}', null);
  db.prepare('INSERT INTO tool_results (tool_use_id,message_uuid,session_id,content,file_path,is_error) VALUES (?,?,?,?,?,?)')
    .run('codex:call_guardian', `${guardianSessionId}:000002`, guardianSessionId, 'ok', null, 0);
  db.prepare('INSERT INTO subagents (agent_id,session_id) VALUES (?,?)').run(guardianSessionId, guardianSessionId);
  db.prepare('INSERT OR REPLACE INTO index_state (jsonl_path,mtime,lines_processed) VALUES (?,?,?)')
    .run(jsonlPath, statSync(jsonlPath).mtimeMs, 2);
  // Simulate a pre-fix database: the old marker is present and the current
  // one is absent, so the next build runs one marker-driven full replay.
  db.prepare("DELETE FROM index_state WHERE jsonl_path LIKE '\\_\\_codex\\_canonical\\_transcript%' ESCAPE '\\'").run();
  db.prepare("INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__codex_canonical_transcript_v2__', 0, 0)").run();
  db.close();

  buildIndex({ claudeDir, codexDir, dbPath, DatabaseImpl: TestDatabase });

  const cleanedDb = new TestDatabase(dbPath);
  assert.equal(cleanedDb.prepare('SELECT COUNT(*) AS c FROM sessions WHERE id=?').get(guardianSessionId).c, 0);
  assert.equal(cleanedDb.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id=?').get(guardianSessionId).c, 0);
  assert.equal(cleanedDb.prepare('SELECT COUNT(*) AS c FROM tool_calls WHERE session_id=?').get(guardianSessionId).c, 0);
  assert.equal(cleanedDb.prepare('SELECT COUNT(*) AS c FROM tool_results WHERE session_id=?').get(guardianSessionId).c, 0);
  assert.equal(cleanedDb.prepare('SELECT COUNT(*) AS c FROM subagents WHERE agent_id=?').get(guardianSessionId).c, 0);
  assert.equal(cleanedDb.prepare("SELECT COUNT(*) AS c FROM messages_fts WHERE messages_fts MATCH 'stale'").get().c, 0);
  cleanedDb.close();
});

test('app indexer maps Codex subagent threads onto parent sessions', () => {
  const home = makeTempDir('obelisk-app-indexer-codex-subagent-');
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  const codexSessionDir = join(codexDir, 'sessions', '2026', '06', '15');
  mkdirSync(join(claudeDir, 'projects'), { recursive: true });
  mkdirSync(codexSessionDir, { recursive: true });

  const parentId = '019ec6ee-cebd-7431-9c93-ceec89a98a5f';
  const childId = '019ec739-9f75-7a02-ba2a-371986e23823';
  writeFileSync(join(codexSessionDir, `rollout-2026-06-15T00-19-59-${parentId}.jsonl`), [
    JSON.stringify({
      timestamp: '2026-06-14T16:19:59.842Z',
      type: 'session_meta',
      payload: {
        id: parentId,
        timestamp: '2026-06-14T16:19:59.842Z',
        cwd: '/tmp/obelisk-app',
        cli_version: '0.135.0-alpha.1',
        source: 'vscode',
        git: { branch: 'feat/codex' },
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T16:20:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'collab_agent_spawn_end',
        call_id: 'call_spawn_1',
        sender_thread_id: parentId,
        new_thread_id: childId,
        new_agent_nickname: 'Plato',
        new_agent_role: 'worker',
        model: 'gpt-5.5',
        reasoning_effort: 'xhigh',
        prompt: 'inspect app-side codex indexing',
        status: 'pending_init',
      },
    }),
    '',
  ].join('\n'));
  writeFileSync(join(codexSessionDir, `rollout-2026-06-15T01-41-42-${childId}.jsonl`), [
    JSON.stringify({
      timestamp: '2026-06-14T17:41:42.924Z',
      type: 'session_meta',
      payload: {
        id: childId,
        timestamp: '2026-06-14T17:41:42.924Z',
        cwd: '/tmp/obelisk-app',
        cli_version: '0.135.0-alpha.1',
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: parentId,
              depth: 1,
              agent_nickname: 'Plato',
              agent_role: 'worker',
            },
          },
        },
        agent_nickname: 'Plato',
        agent_role: 'worker',
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T17:41:43.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'subagent prompt', images: [], local_images: [], text_elements: [] },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T17:41:44.000Z',
      type: 'event_msg',
      payload: { type: 'agent_message', phase: 'final_answer', message: 'subagent answer' },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T17:41:45.000Z',
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'call_child_1', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
    }),
    JSON.stringify({
      timestamp: '2026-06-14T17:41:46.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'call_child_1', output: '/tmp/obelisk-app' },
    }),
    '',
  ].join('\n'));

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  buildIndex({ claudeDir, codexDir, dbPath, DatabaseImpl: TestDatabase });

  const db = new TestDatabase(dbPath);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE id=?').get(`codex:${childId}`).c, 0);
  const subagent = db.prepare('SELECT * FROM subagents WHERE agent_id=?').get(`codex:${childId}`);
  assert.equal(subagent.session_id, `codex:${parentId}`);
  const spawnToolId = `codex:${parentId}:call_spawn_1`;
  assert.equal(subagent.parent_tool_use_id, spawnToolId);
  assert.equal(subagent.agent_type, 'worker');
  assert.equal(subagent.description, 'Plato');

  const spawnMessage = db.prepare('SELECT * FROM messages WHERE uuid=?').get(`codex:${parentId}:000002`);
  assert.equal(spawnMessage.session_id, `codex:${parentId}`);
  assert.equal(spawnMessage.content_type, 'tool_use');
  assert.equal(spawnMessage.source, 'codex');
  assert.equal(db.prepare('SELECT name, message_uuid FROM tool_calls WHERE id=?').get(spawnToolId).message_uuid, spawnMessage.uuid);

  const childMessages = db.prepare('SELECT session_id, agent_id, is_sidechain, source, text FROM messages WHERE agent_id=? ORDER BY timestamp, uuid').all(`codex:${childId}`);
  assert.deepEqual(childMessages.map(m => [m.session_id, m.agent_id, m.is_sidechain, m.source, m.text]), [
    [`codex:${parentId}`, `codex:${childId}`, 1, 'codex', 'subagent prompt'],
    [`codex:${parentId}`, `codex:${childId}`, 1, 'codex', 'subagent answer'],
    [`codex:${parentId}`, `codex:${childId}`, 1, 'codex', null],
  ]);
  const childResult = db.prepare(`
    SELECT tr.content FROM tool_results tr
    JOIN messages m ON m.uuid = tr.message_uuid
    WHERE m.agent_id = ?
  `).get(`codex:${childId}`);
  assert.equal(childResult.content, '/tmp/obelisk-app');
  db.close();
});

for (const configured of [false, true]) {
  test(`app indexes Kiro history with a read-only database and bounded lock wait (${configured ? 'configured' : 'default'} registry)`, () => {
    const home = makeTempDir('obelisk-app-kiro-');
    const root = join(home, '.kiro');
    mkdirSync(root, { recursive: true });
    const sourcePath = join(root, 'data.sqlite3');
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/kiro/conversation.json', import.meta.url), 'utf8'));
    const source = new DatabaseSync(sourcePath);
    source.exec('CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER, updated_at INTEGER)');
    source.prepare('INSERT INTO conversations_v2 VALUES (?, ?, ?, ?, ?)').run(
      fixture.key, fixture.conversation_id, JSON.stringify(fixture.value), fixture.created_at, fixture.updated_at,
    );
    source.close();
    const opens = [];
    class KiroTestDatabase extends TestDatabase {
      constructor(path, options) {
        super(path);
        if (path === sourcePath) opens.push(options);
      }
    }
    const dbPath = join(home, 'index.sqlite');
    buildIndex({
      claudeDir: join(home, '.claude'), codexDir: join(home, '.codex'), dbPath,
      providerRoots: { kiro: root }, DatabaseImpl: KiroTestDatabase,
      ...(configured ? { providerSettings: { providerRoots: { kiro: root } } } : {}),
    });
    assert.ok(opens.length > 0, 'the native Kiro store was actually opened');
    assert.ok(opens.every(options => options.readonly === true && options.fileMustExist === true && options.timeout === 500));
    const db = new TestDatabase(dbPath);
    assert.ok(db.prepare("SELECT text FROM messages WHERE source='kiro' AND text='Example content'").get());
    db.close();
  });
}

test('a newer-format Kiro session does not block a forced rebuild', () => {
  // One unreadable-version file must be skipped and reported, not poison the provider.
  const home = makeTempDir('obelisk-app-kiro-newer-');
  const cli = join(home, '.kiro', 'sessions', 'cli');
  mkdirSync(cli, { recursive: true });
  const header = JSON.parse(readFileSync(new URL('./fixtures/kiro/cli.json', import.meta.url), 'utf8'));
  const events = readFileSync(new URL('./fixtures/kiro/cli.jsonl', import.meta.url), 'utf8');
  writeFileSync(join(cli, 'current.json'), JSON.stringify(header));
  writeFileSync(join(cli, 'current.jsonl'), events);
  writeFileSync(join(cli, 'newer.json'), JSON.stringify({ ...header, session_id: 'newer', session_state: { ...header.session_state, version: 'v99' } }));
  writeFileSync(join(cli, 'newer.jsonl'), events);
  const dbPath = join(home, 'index.sqlite');
  const result = buildIndex({
    claudeDir: join(home, '.claude'), codexDir: join(home, '.codex'), dbPath,
    providerRoots: { kiro: join(home, '.kiro') }, DatabaseImpl: TestDatabase, force: true,
  });
  assert.equal(result.complete, true);
  assert.ok(result.skippedFiles.some(file => file.path === join(cli, 'newer.json')), JSON.stringify(result.skippedFiles));
  const db = new TestDatabase(dbPath);
  assert.deepEqual(db.prepare("SELECT count(*) AS n FROM sessions WHERE source='kiro'").get().n, 1);
  db.close();
});

for (const force of [false, true]) {
  test(`an indexed Kiro session survives an upgrade that drops its cwd (${force ? 'forced' : 'ordinary'} rebuild)`, () => {
    // The skipped file's header no longer derives the indexed id; its path must.
    const home = makeTempDir('obelisk-app-kiro-upgrade-');
    const cli = join(home, '.kiro', 'sessions', 'cli');
    mkdirSync(cli, { recursive: true });
    const header = JSON.parse(readFileSync(new URL('./fixtures/kiro/cli.json', import.meta.url), 'utf8'));
    writeFileSync(join(cli, 'sample.json'), JSON.stringify(header));
    writeFileSync(join(cli, 'sample.jsonl'), readFileSync(new URL('./fixtures/kiro/cli.jsonl', import.meta.url), 'utf8'));
    const dbPath = join(home, 'index.sqlite');
    const options = {
      claudeDir: join(home, '.claude'), codexDir: join(home, '.codex'), dbPath,
      providerRoots: { kiro: join(home, '.kiro') }, DatabaseImpl: TestDatabase,
    };
    buildIndex(options);
    const rows = () => {
      const db = new TestDatabase(dbPath);
      try {
        return {
          sessions: db.prepare("SELECT id FROM sessions WHERE source='kiro'").all().map(row => row.id),
          messages: db.prepare("SELECT count(*) AS n FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE source='kiro')").get().n,
        };
      } finally { db.close(); }
    };
    const before = rows();
    assert.equal(before.sessions.length, 1);
    assert.ok(before.messages > 0);
    const { cwd: _cwd, ...upgraded } = header;
    writeFileSync(join(cli, 'sample.json'), JSON.stringify({ ...upgraded, session_state: { ...header.session_state, version: 'v99' } }));
    const result = buildIndex({ ...options, force });
    assert.ok(result.skippedFiles.some(file => file.path === join(cli, 'sample.json')), JSON.stringify(result.skippedFiles));
    assert.deepEqual(rows(), before);
  });

  test(`an unattributed newer-format Kiro file withholds Kiro deletions (${force ? 'forced' : 'ordinary'} rebuild)`, () => {
    // The newer file may be another copy of the vanished session; nothing certifies it is not.
    const home = makeTempDir('obelisk-app-kiro-unattributed-');
    const cli = join(home, '.kiro', 'sessions', 'cli');
    mkdirSync(cli, { recursive: true });
    const header = JSON.parse(readFileSync(new URL('./fixtures/kiro/cli.json', import.meta.url), 'utf8'));
    const events = readFileSync(new URL('./fixtures/kiro/cli.jsonl', import.meta.url), 'utf8');
    writeFileSync(join(cli, 'sample.json'), JSON.stringify(header));
    writeFileSync(join(cli, 'sample.jsonl'), events);
    const dbPath = join(home, 'index.sqlite');
    const options = {
      claudeDir: join(home, '.claude'), codexDir: join(home, '.codex'), dbPath,
      providerRoots: { kiro: join(home, '.kiro') }, DatabaseImpl: TestDatabase,
    };
    buildIndex(options);
    writeFileSync(join(cli, 'other.json'), JSON.stringify({ ...header, session_id: 'other', session_state: { ...header.session_state, version: 'v99' } }));
    writeFileSync(join(cli, 'other.jsonl'), events);
    rmSync(join(cli, 'sample.json')); rmSync(join(cli, 'sample.jsonl'));
    const result = buildIndex({ ...options, force });
    assert.equal(result.complete, true);
    const db = new TestDatabase(dbPath);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sessions WHERE source='kiro'").get().n, 1);
    db.close();
  });
}

test('desktop replacement retains retired provider history and schedules old checkpoints for replay', () => {
  const home = makeTempDir('obelisk-app-retired-providers-');
  const claudeDir = join(home, '.claude');
  const oldPath = join(home, 'old.sqlite');
  const newPath = join(home, 'replacement.sqlite');
  const options = { claudeDir, DatabaseImpl: TestDatabase, providerSettings: { retiredProviders: ['hermes', 'codex'] } };
  buildIndex({ ...options, dbPath: oldPath });
  const old = new TestDatabase(oldPath);
  old.prepare('INSERT INTO sessions (id,source,jsonl_path) VALUES (?,?,?)')
    .run('hermes:old', 'hermes', join(home, 'missing', 'state.db'));
  old.prepare('INSERT INTO messages (uuid,session_id,type,role,text,source) VALUES (?,?,?,?,?,?)')
    .run('hermes-message', 'hermes:old', 'user', 'user', 'retainedhermesword', 'hermes');
  old.prepare('INSERT INTO summaries (id,session_id,content,source) VALUES (?,?,?,?)')
    .run('hermes-summary', 'hermes:old', 'summary', 'hermes');
  old.prepare('INSERT INTO index_state (jsonl_path,mtime,lines_processed,cursor) VALUES (?,?,?,?)')
    .run('hermes-unit:hermes:old', 1, 1, 'legacy-cursor');

  old.prepare('INSERT INTO sessions (id,source,jsonl_path) VALUES (?,?,?)')
    .run('codex:old', 'codex', join(home, 'missing', 'codex.jsonl'));
  old.prepare('INSERT INTO messages (uuid,session_id,type,role,text,source) VALUES (?,?,?,?,?,?)')
    .run('codex-message', 'codex:old', 'user', 'user', 'retainedcodexword', 'codex');
  old.prepare('INSERT INTO index_state (jsonl_path,mtime,lines_processed,cursor) VALUES (?,?,?,?)')
    .run(join(home, 'missing', 'codex.jsonl'), 1, 1, '1:1');
  old.close();
  const result = buildIndex({ ...options, dbPath: newPath, preserveDbPath: oldPath, force: true });
  assert.equal(result.complete, true);
  const db = new TestDatabase(newPath);
  assert.equal(db.prepare('SELECT id FROM sessions WHERE id=?').get('hermes:old').id, 'hermes:old');
  assert.equal(db.prepare('SELECT uuid FROM messages_fts WHERE messages_fts MATCH ?').get('retainedhermesword').uuid, 'hermes-message');
  assert.equal(db.prepare('SELECT content FROM summaries WHERE id=?').get('hermes-summary').content, 'summary');
  const checkpoint = db.prepare('SELECT cursor,replay_required FROM index_state WHERE jsonl_path=?').get('hermes-unit:hermes:old');
  assert.equal(checkpoint.cursor, 'legacy-cursor');
  assert.equal(checkpoint.replay_required, 1);

  assert.equal(db.prepare('SELECT id FROM sessions WHERE id=?').get('codex:old').id, 'codex:old');
  assert.equal(db.prepare('SELECT uuid FROM messages_fts WHERE messages_fts MATCH ?').get('retainedcodexword').uuid, 'codex-message');
  db.close();
});

test('desktop buildIndex omits existing JSONL watchHints for retired Claude provider', () => {
  const home = makeTempDir('obelisk-app-retired-watch-hints-');
  const claudeDir = join(home, '.claude');
  const projectDir = join(claudeDir, 'projects', 'demo-proj');
  mkdirSync(projectDir, { recursive: true });
  const jsonlPath = join(projectDir, '11111111-1111-4111-8111-111111111111.jsonl');
  writeFileSync(jsonlPath, `${JSON.stringify({
    type: 'user',
    uuid: 'u-1',
    sessionId: '11111111-1111-4111-8111-111111111111',
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content: 'claude watch hint check' },
  })}\n`);
  const dbPath = join(home, 'index.sqlite');
  const isolatedRoots = { claude: claudeDir };
  const active = buildIndex({
    dbPath,
    claudeDir,
    DatabaseImpl: TestDatabase,
    providerSettings: { providerRoots: isolatedRoots },
  });
  assert.equal(active.complete, true);
  assert.ok(active.watchHints.includes(jsonlPath));

  const retired = buildIndex({
    dbPath,
    claudeDir,
    DatabaseImpl: TestDatabase,
    providerSettings: { providerRoots: isolatedRoots, retiredProviders: ['claude'] },
  });
  assert.equal(retired.complete, true);
  assert.equal(retired.watchHints.includes(jsonlPath), false);

  // Legacy Claude sessions with NULL source must also be treated as retired Claude.
  const legacyDb = new TestDatabase(dbPath);
  legacyDb.prepare('UPDATE sessions SET source = NULL').run();
  legacyDb.close();
  const retiredLegacy = buildIndex({
    dbPath,
    claudeDir,
    DatabaseImpl: TestDatabase,
    providerSettings: { providerRoots: isolatedRoots, retiredProviders: ['claude'] },
  });
  assert.equal(retiredLegacy.complete, true);
  assert.equal(retiredLegacy.watchHints.includes(jsonlPath), false);
});
