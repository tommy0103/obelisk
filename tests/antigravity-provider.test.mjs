// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The desktop app shares the step-log parser with the CLI provider, whose
// tests cover parsing in depth. These tests cover what differs: the data root,
// the source identity, and summary-database locks on the desktop root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  antigravityCliSessionId,
  antigravitySessionId,
  createAntigravityCliProvider,
  createAntigravityProvider,
} from '../packages/core/src/providers/antigravity.ts';
import { exactStatSync } from '../packages/core/src/providers/exact-stat.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { RetryableSourceReadError } from '../packages/core/src/providers/source-read-error.ts';
import { createProviderIndexPlan, indexProviderPlan } from '../packages/core/src/provider-indexing.ts';
import { ensureFtsReady, refreshSessionProjectPaths } from '../packages/core/src/index-finalize.ts';
import { exportIndexedSessionsAsUsf, selectIndexedSessions } from '../packages/core/src/trace-io.ts';
import { getSessionStorageMode } from '../packages/core/src/persist-usf.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { assembleUsf, validateUsf } from '../packages/core/src/usf.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const INDEX_SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function createSummaryDb(rootDir, rows) {
  const dbPath = join(rootDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)');
  for (const row of rows) insert.run(row.id, row.title, JSON.stringify(row.workspaceUris ?? []));
  db.close();
  return dbPath;
}

function writeTranscript(rootDir, conversationId, request) {
  const logsDir = join(rootDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const lines = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T10:00:00Z', content: `<USER_REQUEST>\n${request}\n</USER_REQUEST>` },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02Z',
      thinking: 'Look at the file.', input_tokens: 10, cache_read_tokens: 90, output_tokens: 5,
      tool_calls: [{ name: 'view_file', args: { AbsolutePath: '"/repo/README.md"' } }],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-01T10:00:03Z', content: '# README' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:04Z', content: 'Done.' },
  ];
  const transcript = join(logsDir, 'transcript_full.jsonl');
  writeFileSync(transcript, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return transcript;
}

function runIndex(db, providers, options = {}) {
  const plan = createProviderIndexPlan(db, createProviderRegistry(providers), options);
  publishPlan(db, plan);
  return plan;
}

function publishPlan(db, plan) {
  db.exec('BEGIN IMMEDIATE');
  indexProviderPlan({ db, plan, runTransaction: (_label, work) => work(), onError: (error) => { throw error; } });
  db.exec('COMMIT');
  refreshSessionProjectPaths(db, null);
  ensureFtsReady(db, {});
}

for (const [source, createProvider] of [['antigravity', createAntigravityProvider], ['antigravity-cli', createAntigravityCliProvider]]) {
  const nextTurn = JSON.stringify({
    step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
    created_at: '2026-12-01T10:00:05Z', content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>',
  }) + '\n';

  test(`${source} publishes discovered turns while the transcript grows and picks up the append on the next refresh`, () => {
    const rootDir = makeTempDir('obelisk-ag-append-');
    const transcript = writeTranscript(rootDir, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'First turn');
    const provider = createProvider({ rootDir });
    const db = new DatabaseSync(':memory:');
    db.exec(INDEX_SCHEMA);
    const userTurns = () => db.prepare("SELECT text FROM messages WHERE role = 'user' ORDER BY uuid").all().map(row => row.text);

    const plan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
    appendFileSync(transcript, nextTurn);
    publishPlan(db, plan);
    assert.deepEqual(userTurns(), ['First turn']);
    runIndex(db, [provider]);
    assert.deepEqual(userTurns(), ['First turn', 'Second turn']);
    assert.equal(runIndex(db, [provider]).items.length, 0);
    db.close();
  });

  test(`${source} rejects a longer transcript that rewrites a discovered turn`, () => {
    const rootDir = makeTempDir('obelisk-ag-rewrite-');
    const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    writeTranscript(rootDir, convId, 'First turn');
    const provider = createProvider({ rootDir });
    const [unit] = provider.discover({ lastCursor: () => null });
    const rewritten = writeTranscript(rootDir, convId, 'Other turn');
    appendFileSync(rewritten, nextTurn);
    assert.throws(() => [...provider.parse(unit, null)], RetryableSourceReadError);
  });
}

test('Antigravity rejects a growing rewrite during discovery rather than validating only its prefix', () => {
  const rootDir = makeTempDir('obelisk-ag-discover-race-');
  const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const transcript = writeTranscript(rootDir, convId, 'First turn');
  const provider = createAntigravityProvider({ rootDir });
  const issues = [];
  const read = fs.readFileSync;
  try {
    fs.readFileSync = (path, ...options) => {
      if (path === transcript) {
        writeTranscript(rootDir, convId, 'Other turn');
        appendFileSync(transcript, '{"step_index":');
      }
      return read(path, ...options);
    };
    syncBuiltinESMExports();
    const units = provider.discover({ lastCursor: () => null, reportIncompleteInventory: (issue) => issues.push(issue) });
    assert.equal(units.length, 0);
    assert.match(issues[0]?.error, /transcript changed during indexing/);
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
});

for (const suffix of ['', '{"step_index":']) test(`Antigravity rejects a ${suffix ? 'growing' : 'equal-size'} rewrite during the parse read`, () => {
  const rootDir = makeTempDir('obelisk-ag-read-race-');
  const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const transcript = writeTranscript(rootDir, convId, 'First turn');
  utimesSync(transcript, 1, 1);
  const provider = createAntigravityProvider({ rootDir });
  const [unit] = provider.discover({ lastCursor: () => null });
  const read = fs.readFileSync;
  try {
    fs.readFileSync = (path, ...options) => {
      const bytes = read(path, ...options);
      if (path === transcript) {
        writeTranscript(rootDir, convId, 'Other turn');
        if (suffix) appendFileSync(transcript, suffix);
      }
      return bytes;
    };
    syncBuiltinESMExports();
    assert.throws(() => [...provider.parse(unit, null)], RetryableSourceReadError);
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
});

test('desktop and CLI roots index as separate sources even for the same conversation id', () => {
  const home = makeTempDir('obelisk-ag-desktop-home-');
  const desktopRoot = join(home, '.gemini', 'antigravity');
  const cliRoot = join(home, '.gemini', 'antigravity-cli');
  const convId = '0f0f0f0f-1111-4222-8333-444444444444';
  for (const [root, title] of [[desktopRoot, 'Desktop title'], [cliRoot, 'CLI title']]) {
    mkdirSync(root, { recursive: true });
    createSummaryDb(root, [{ id: convId, title }]);
    writeTranscript(root, convId, `${title} request`);
  }

  const desktop = createAntigravityProvider({ homeDir: home });
  assert.equal(desktop.descriptor.defaultRoot, desktopRoot);
  const [unit] = desktop.discover({ lastCursor: () => null });
  const records = [...desktop.parse(unit, null)];
  assertHarnessConformance(records);

  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);
  runIndex(db, [desktop, createAntigravityCliProvider({ homeDir: home })]);
  const sessions = db.prepare('SELECT id, title, source, message_count FROM sessions ORDER BY id').all().map((row) => ({ ...row }));
  assert.deepEqual(sessions, [
    { id: antigravityCliSessionId(convId), title: 'CLI title', source: 'antigravity-cli', message_count: 4 },
    { id: antigravitySessionId(convId), title: 'Desktop title', source: 'antigravity', message_count: 4 },
  ]);
  const usage = db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE session_id = ? AND content_type = 'thinking'")
    .get(antigravitySessionId(convId));
  assert.deepEqual({ ...usage }, { input_tokens: 100, output_tokens: 5 });

  const api = createQueryApi(db);
  assert.deepEqual(api.search('request', { source: 'antigravity' }).map((hit) => hit.session.id), [antigravitySessionId(convId)]);
  const user = records.find((record) => record.kind === 'message' && record.role === 'user');
  const session = records.find((record) => record.kind === 'session');
  const raw = desktop.raw({ source: 'antigravity', messageUuid: user.uuid, session: { id: session.id, jsonl_path: session.jsonl_path }, agentId: null });
  assert.equal(raw?.messageText, 'Desktop title request');
  db.close();
});

test('a locked desktop summary database keeps the indexed title and project until it can be read', () => {
  const rootDir = makeTempDir('obelisk-ag-desktop-lock-');
  const convId = '0e0e0e0e-1111-4222-8333-444444444444';
  const workspaceDir = join(rootDir, 'repo');
  mkdirSync(workspaceDir);
  const summaryDbPath = createSummaryDb(rootDir, [{ id: convId, title: 'Summary title', workspaceUris: [pathToFileURL(workspaceDir).href] }]);
  writeTranscript(rootDir, convId, 'First request');

  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);
  const provider = createAntigravityProvider({
    rootDir,
    openDatabase: (path) => new DatabaseSync(path, { readOnly: true, timeout: 0 }),
  });
  const readSession = () => ({ ...db.prepare('SELECT title, project FROM sessions WHERE id = ?').get(antigravitySessionId(convId)) });
  runIndex(db, [provider]);
  const indexed = readSession();
  assert.equal(indexed.title, 'Summary title');
  assert.ok(indexed.project);

  const locker = new DatabaseSync(summaryDbPath);
  locker.exec('BEGIN EXCLUSIVE');
  try {
    const locked = runIndex(db, [provider]);
    assert.equal(locked.items.length, 0);
    assert.equal(locked.incompleteProviders.has('antigravity'), true);
    assert.deepEqual(readSession(), indexed);
    locker.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('Renamed', convId);
    locker.exec('COMMIT');
  } finally {
    locker.close();
  }

  const unlocked = runIndex(db, [provider]);
  assert.equal(unlocked.incompleteProviders.size, 0);
  assert.deepEqual(readSession(), { title: 'Renamed', project: indexed.project });
  db.close();
});

test('antigravity-cli keeps its pre-merge cursor format and writes the current index marker', () => {
  const rootDir = makeTempDir('obelisk-ag-cli-upgrade-');
  const convId = '0d0d0d0d-1111-4222-8333-444444444444';
  createSummaryDb(rootDir, [{ id: convId, title: 'CLI title' }]);
  const transcript = writeTranscript(rootDir, convId, 'CLI request');
  const stat = exactStatSync(transcript);
  // Literal values written by the antigravity-cli provider before this change.
  const meta = Buffer.from(JSON.stringify(['CLI title', null, 0])).toString('base64url');
  const legacyCursor = `${stat.mtimeMs}:0:antigravity-cli-snapshot-v1:${stat.ctimeMs}:${stat.size}:${stat.ino}:${meta}`;

  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);
  const provider = createAntigravityCliProvider({ rootDir });
  // An existing database carrying the legacy 7-part cursor skips re-indexing on upgrade.
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, ?, 0, ?)').run(transcript, stat.mtimeMs, legacyCursor);
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)').run('__antigravity_cli_canonical_transcript_v2__', Date.now());
  assert.equal(runIndex(db, [provider]).items.length, 0);

  // Fresh indexing preserves the legacy 7-part prefix + marker and appends only the prefix proof suffix.
  const freshDb = new DatabaseSync(':memory:');
  freshDb.exec(INDEX_SCHEMA);
  runIndex(freshDb, [provider]);
  const storedCursor = freshDb.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(transcript).cursor;
  assert.ok(storedCursor.startsWith(`${legacyCursor}:`), `expected legacy 7-part prefix, got ${storedCursor}`);
  assert.ok(freshDb.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get('__antigravity_cli_canonical_transcript_v2__'));
  assert.equal(runIndex(freshDb, [provider]).items.length, 0);

  // Corrupt or trailing-extra 8th segments must NOT match cursorBaseMatches and must force re-indexing.
  for (const badCursor of [`${legacyCursor}:corrupt`, `${storedCursor}:extra`, `${storedCursor}!!!`]) {
    freshDb.prepare('UPDATE index_state SET cursor = ? WHERE jsonl_path = ?').run(badCursor, transcript);
    assert.equal(runIndex(freshDb, [provider]).items.length, 1, `corrupt cursor suffix must trigger re-index: ${badCursor}`);
    assert.equal(freshDb.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(transcript).cursor, storedCursor);
  }
  db.close();
  freshDb.close();
});

test('Antigravity verified monotonic appends avoid retracting unchanged messages and match a fresh index (ADR-0007)', () => {
  const rootDir = makeTempDir('obelisk-ag-diff-persist-');
  const convId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const transcript = writeTranscript(rootDir, convId, 'First turn');
  const provider = createAntigravityProvider({ rootDir });
  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);

  runIndex(db, [provider]);
  const initialRowids = db.prepare('SELECT uuid, rowid FROM messages ORDER BY uuid').all();
  assert.ok(initialRowids.length >= 4);

  // Append a new monotonic turn; verified prefix allows diff persistence without retractSessionIds.
  const appendedLines = [
    {
      step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-12-01T10:00:05Z', content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>',
    },
    {
      step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-01T10:00:06Z', content: 'Second reply.',
      tool_calls: [{ name: 'view_file', args: { AbsolutePath: '"/repo/a.ts"' } }],
    },
    {
      step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE',
      created_at: '2026-12-01T10:00:07Z', content: 'export const a = 1;',
    },
  ];
  appendFileSync(transcript, appendedLines.map(line => JSON.stringify(line)).join('\n') + '\n');

  const secondPlan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
  assert.equal(secondPlan.items.length, 1);
  assert.equal(secondPlan.items[0].unit.retractSessionIds, undefined, 'verified monotonic append skips cascade retract');
  publishPlan(db, secondPlan);

  // Prior rows keep their exact original rowids (proving zero delete+reinsert churn on unchanged messages).
  const afterRowids = new Map(db.prepare('SELECT uuid, rowid FROM messages').all().map(r => [r.uuid, r.rowid]));
  for (const { uuid, rowid } of initialRowids) {
    assert.equal(afterRowids.get(uuid), rowid, `unchanged message ${uuid} must retain its rowid`);
  }
  db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1)");

  // Compare complete database state against a fresh full index of the same final transcript.
  const freshDb = new DatabaseSync(':memory:');
  freshDb.exec(INDEX_SCHEMA);
  runIndex(freshDb, [provider]);
  for (const sql of [
    'SELECT id, title, project, project_path, started_at, ended_at, message_count, source, started_by FROM sessions ORDER BY id',
    'SELECT uuid, session_id, type, parent_uuid, timestamp, role, text, content_type, is_meta, visibility, input_tokens, output_tokens, cwd, source, harness_kind FROM messages ORDER BY uuid',
    'SELECT id, message_uuid, session_id, name, presentation, input_json, file_path FROM tool_calls ORDER BY id',
    'SELECT tool_use_id, message_uuid, session_id, content, file_path, is_error FROM tool_results ORDER BY tool_use_id',
  ]) {
    assert.deepEqual(db.prepare(sql).all(), freshDb.prepare(sql).all(), `diff persist diverged on: ${sql}`);
  }

  // Non-monotonic step_index append falls back safely to retractSessionIds.
  appendFileSync(transcript, JSON.stringify({
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: '2026-12-01T10:00:08Z', content: 'Out-of-order response.',
  }) + '\n');
  const fallbackPlan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
  assert.deepEqual(fallbackPlan.items[0].unit.retractSessionIds, [antigravitySessionId(convId)]);
  publishPlan(db, fallbackPlan);
  const freshDb2 = new DatabaseSync(':memory:');
  freshDb2.exec(INDEX_SCHEMA);
  runIndex(freshDb2, [provider]);
  assert.deepEqual(
    db.prepare('SELECT uuid, parent_uuid, text FROM messages ORDER BY uuid').all(),
    freshDb2.prepare('SELECT uuid, parent_uuid, text FROM messages ORDER BY uuid').all(),
  );

  db.close();
  freshDb.close();
  freshDb2.close();
});

test('Antigravity diff persist handles delayed tool output and falls back on metadata/placeholder edge cases', () => {
  const rootDir = makeTempDir('obelisk-ag-diff-edges-');
  const convDelayed = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const delayedTranscript = join(rootDir, 'brain', convDelayed, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(delayedTranscript), { recursive: true });
  // Initial snapshot: planner issues a tool call whose output has not arrived yet.
  writeFileSync(delayedTranscript, [
    {
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-12-01T11:00:00Z', content: '<USER_REQUEST>\nDelayed tool test\n</USER_REQUEST>',
    },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-01T11:00:01Z', content: 'Calling tool.',
      tool_calls: [{ name: 'read_file', args: { Path: '"/repo/x.ts"' } }],
    },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const workspaceDir = join(rootDir, 'ws-a');
  const workspaceDirB = join(rootDir, 'ws-b');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(workspaceDirB, { recursive: true });
  const summaryDbPath = createSummaryDb(rootDir, [
    { id: convDelayed, title: 'Initial Title', workspaceUris: [pathToFileURL(workspaceDir).href] },
  ]);
  const provider = createAntigravityProvider({ rootDir });
  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);
  runIndex(db, [provider]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_results').get().n, 0);
  const beforeRowids = db.prepare('SELECT uuid, rowid FROM messages ORDER BY uuid').all();

  // 1) Delayed tool output arrives in an appended turn: diff-persist pairs it cleanly without deleting prior messages.
  appendFileSync(delayedTranscript, JSON.stringify({
    step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE',
    created_at: '2026-12-01T11:00:02Z', content: 'file body',
  }) + '\n');
  const delayedPlan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
  assert.equal(delayedPlan.items[0].unit.retractSessionIds, undefined, 'delayed tool output append uses diff persist');
  publishPlan(db, delayedPlan);
  assert.equal(db.prepare('SELECT content FROM tool_results').get()?.content, 'file body');
  const afterRowids = new Map(db.prepare('SELECT uuid, rowid FROM messages').all().map(r => [r.uuid, r.rowid]));
  for (const { uuid, rowid } of beforeRowids) {
    assert.equal(afterRowids.get(uuid), rowid);
  }

  // 2) Clearing title back to empty/null alongside a growth forces retractSessionIds so stale title is not retained.
  const sumDb = new DatabaseSync(summaryDbPath);
  sumDb.prepare("UPDATE conversation_summaries SET title = '' WHERE conversation_id = ?").run(convDelayed);
  sumDb.close();
  appendFileSync(delayedTranscript, JSON.stringify({
    step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: '2026-12-01T11:00:03Z', content: 'After title cleared.',
  }) + '\n');
  const titleClearedPlan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
  assert.deepEqual(titleClearedPlan.items[0].unit.retractSessionIds, [antigravitySessionId(convDelayed)]);
  publishPlan(db, titleClearedPlan);
  assert.equal(
    db.prepare('SELECT title FROM sessions WHERE id = ?').get(antigravitySessionId(convDelayed)).title,
    'Delayed tool test',
    'title falls back to first user message rather than retaining cleared summary title',
  );

  // 3) Changing workspace cwd or startedByAgent alongside growth falls back to retractSessionIds.
  const sumDb2 = new DatabaseSync(summaryDbPath);
  sumDb2.prepare('UPDATE conversation_summaries SET workspace_uris = ?, nesting_depth = 1 WHERE conversation_id = ?')
    .run(JSON.stringify([pathToFileURL(workspaceDirB).href]), convDelayed);
  sumDb2.close();
  appendFileSync(delayedTranscript, JSON.stringify({
    step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: '2026-12-01T11:00:04Z', content: 'After metadata change.',
  }) + '\n');
  const metaChangePlan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
  assert.deepEqual(metaChangePlan.items[0].unit.retractSessionIds, [antigravitySessionId(convDelayed)]);
  publishPlan(db, metaChangePlan);
  assert.equal(db.prepare('SELECT started_by FROM sessions WHERE id = ?').get(antigravitySessionId(convDelayed)).started_by, 'agent');

  // 4) A 0-message :workspace placeholder session growing to non-empty must retract the synthetic :workspace row.
  const convEmpty = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const emptyTranscript = join(rootDir, 'brain', convEmpty, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(emptyTranscript), { recursive: true });
  writeFileSync(emptyTranscript, JSON.stringify({
    step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
    created_at: '2026-12-01T12:00:00Z', content: '<ADDITIONAL_METADATA>meta only</ADDITIONAL_METADATA>',
  }) + '\n');
  const sumDb3 = new DatabaseSync(summaryDbPath);
  sumDb3.prepare("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, '', 0)")
    .run(convEmpty, 'Placeholder', JSON.stringify([pathToFileURL(workspaceDir).href]));
  sumDb3.close();
  runIndex(db, [provider]);
  assert.ok(db.prepare('SELECT uuid FROM messages WHERE uuid = ?').get(`${antigravitySessionId(convEmpty)}:workspace`));

  appendFileSync(emptyTranscript, JSON.stringify({
    step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
    created_at: '2026-12-01T12:00:01Z', content: '<USER_REQUEST>\nNow real content\n</USER_REQUEST>',
  }) + '\n');
  const growPlan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
  assert.deepEqual(growPlan.items[0].unit.retractSessionIds, [antigravitySessionId(convEmpty)]);
  publishPlan(db, growPlan);
  assert.equal(
    db.prepare('SELECT uuid FROM messages WHERE uuid = ?').get(`${antigravitySessionId(convEmpty)}:workspace`),
    undefined,
    'synthetic :workspace placeholder row is retracted once canonical messages arrive',
  );

  // 5) replay_required=1 forces retraction even on a monotonic append so stale prior-version rows cannot survive.
  const staleUuid = `${antigravitySessionId(convDelayed)}:stale-legacy`;
  db.prepare(`
    INSERT INTO messages (uuid, session_id, type, role, text, content_type, is_meta, visibility, is_sidechain, source)
    VALUES (?, ?, 'assistant', 'assistant', 'stale row', 'text', 0, 'visible', 0, 'antigravity')
  `).run(staleUuid, antigravitySessionId(convDelayed));
  db.prepare('UPDATE index_state SET replay_required = 1 WHERE jsonl_path = ?').run(delayedTranscript);
  appendFileSync(delayedTranscript, JSON.stringify({
    step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: '2026-12-01T11:00:05Z', content: 'Monotonic append during pending replay.',
  }) + '\n');
  const replayPlan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
  assert.deepEqual(replayPlan.items[0].unit.retractSessionIds, [antigravitySessionId(convDelayed)]);
  publishPlan(db, replayPlan);
  assert.equal(db.prepare('SELECT uuid FROM messages WHERE uuid = ?').get(staleUuid), undefined, 'stale row retracted when replay_required=1');

  // 6) Non-safe-integer step_index converges cleanly on re-discovery and falls back to retract on append.
  const convFloat = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const floatTranscript = join(rootDir, 'brain', convFloat, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(floatTranscript), { recursive: true });
  writeFileSync(floatTranscript, [
    {
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-12-01T13:00:00Z', content: '<USER_REQUEST>\nFloat step\n</USER_REQUEST>',
    },
    {
      step_index: 1.5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-01T13:00:01Z', content: 'Non-integer step index.',
    },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  assert.equal(runIndex(db, [provider]).items.length, 1);
  assert.equal(runIndex(db, [provider]).items.length, 0, 'non-safe-integer step_index converges without re-index loop');
  appendFileSync(floatTranscript, JSON.stringify({
    step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: '2026-12-01T13:00:02Z', content: 'After float step.',
  }) + '\n');
  const floatAppendPlan = createProviderIndexPlan(db, createProviderRegistry([provider]), {});
  assert.deepEqual(floatAppendPlan.items[0].unit.retractSessionIds, [antigravitySessionId(convFloat)]);
  publishPlan(db, floatAppendPlan);
  assert.equal(runIndex(db, [provider]).items.length, 0);

  db.close();
});

test('Antigravity decodeArgs RFC-8259 fast-path matches JSON.parse across primitives, numbers, containers, and non-JSON strings', () => {
  const rootDir = makeTempDir('obelisk-ag-decode-args-');
  const convId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const transcript = join(rootDir, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(transcript), { recursive: true });
  const rawArgs = {
    wsTrue: '  true\n',
    wsFalse: '\tfalse ',
    wsNull: ' null\r\n',
    wsInt: ' 42 ',
    negExp: '-3.5e2',
    zero: '0',
    jsonObj: ' {"a":1,"b":[true,null]} ',
    jsonArr: '\n[1, "two"]\t',
    jsonStr: ' "/repo/path.ts" ',
    nbspTrue: '\u00a0true',
    leadingZeroNum: '0123',
    plusNum: '+42',
    uuidLike: '0195d031-abcd-4000-8000-000000000000',
    flag: '-rf',
    badObj: '{not json}',
    badArr: '[1, 2',
    badStr: '"unterminated',
    plain: 'export const x = 1;',
    empty: '',
    wsOnly: '   ',
  };
  writeFileSync(transcript, [
    {
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-12-01T14:00:00Z', content: '<USER_REQUEST>\nCheck args\n</USER_REQUEST>',
    },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-01T14:00:01Z', content: 'Calling.',
      tool_calls: [{ name: 'test_tool', args: rawArgs }],
    },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);
  runIndex(db, [createAntigravityProvider({ rootDir })]);
  const stored = JSON.parse(db.prepare('SELECT input_json FROM tool_calls').get().input_json);
  const expected = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    try { expected[k] = JSON.parse(v); } catch { expected[k] = v; }
  }
  assert.deepEqual(stored, expected);
  db.close();
});

test('Antigravity falls back to retract when an appended tail contains a damaged JSON line', () => {
  const rootDir = makeTempDir('obelisk-ag-damaged-tail-');
  const convId = 'abababab-1111-4222-8333-444444444444';
  const transcript = writeTranscript(rootDir, convId, 'First clean turn');
  const provider = createAntigravityProvider({ rootDir });
  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);

  runIndex(db, [provider]);
  appendFileSync(
    transcript,
    '{damaged non-json line\n'
      + JSON.stringify({
        step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
        created_at: '2026-12-01T10:00:05Z', content: '<USER_REQUEST>\nAfter damaged line\n</USER_REQUEST>',
      }) + '\n',
  );
  const later = new Date(Date.now() + 20_000);
  utimesSync(transcript, later, later);

  const plan = createProviderIndexPlan(db, createProviderRegistry([provider]));
  assert.equal(plan.items.length, 1);
  assert.deepEqual(plan.items[0].unit.retractSessionIds, [antigravitySessionId(convId)]);

  runIndex(db, [provider]);
  const freshDb = new DatabaseSync(':memory:');
  freshDb.exec(INDEX_SCHEMA);
  runIndex(freshDb, [provider]);
  const readRows = (conn) => ({
    messages: conn.prepare('SELECT uuid, role, text, content_type, timestamp FROM messages ORDER BY uuid').all(),
    toolCalls: conn.prepare('SELECT id, name, file_path FROM tool_calls ORDER BY id').all(),
    toolResults: conn.prepare('SELECT tool_use_id, content, is_error FROM tool_results ORDER BY tool_use_id').all(),
  });
  assert.deepEqual(readRows(db), readRows(freshDb));
  db.close();
  freshDb.close();
});

for (const [source, createProvider, legacyMarker, v2Marker] of [
  ['antigravity', createAntigravityProvider, '__antigravity_canonical_transcript_v1__', '__antigravity_canonical_transcript_v2__'],
  ['antigravity-cli', createAntigravityCliProvider, '__antigravity_cli_canonical_transcript_v1__', '__antigravity_cli_canonical_transcript_v2__'],
]) {
  const multiPartSteps = () => [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T10:00:00.000Z', content: '<USER_REQUEST>\nInspect files\n</USER_REQUEST>' },
    {
      step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02.000Z',
      thinking: 'first thought', content: 'first reply', model: 'gemini-4-neon-xhigh',
      input_tokens: 10, cache_read_tokens: 5, output_tokens: 3,
      tool_calls: [
        { name: 'view_file', args: { AbsolutePath: '/repo/a.ts' } },
        { name: 'view_file', args: { AbsolutePath: '/repo/b.ts' } },
      ],
    },
    { step_index: 3, source: 'MODEL', type: 'VIEW_FILE', status: 'DONE', created_at: '2026-12-01T10:00:05.000Z', content: 'contents of a' },
    // Paired second tool output has no timestamp of its own: result.at must be omitted.
    { step_index: 4, source: 'MODEL', type: 'VIEW_FILE', status: 'DONE', content: 'contents of b' },
    {
      // Repeated step_index and identical timestamp belong to a distinct step line.
      step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02.000Z',
      thinking: 'second thought', content: 'second reply', model: 'gemini-4-neon-xhigh',
      input_tokens: 20, output_tokens: 4,
      tool_calls: [{ name: 'view_file', args: { AbsolutePath: '/repo/c.ts' } }],
    },
    { step_index: 3, source: 'MODEL', type: 'VIEW_FILE', status: 'DONE', created_at: '2026-12-01T10:00:08.000Z', content: 'contents of c' },
  ];

  const writeRawSteps = (rootDir, convId, steps) => {
    const logsDir = join(rootDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
    return file;
  };

  const assertGroupedUsf = (usf) => {
    const items = usf.turns.flatMap((turn) => turn.items);
    assert.deepEqual(items.map((item) => item.type), ['user', 'assistant', 'assistant']);
    const [first, second] = items.slice(1);
    assert.deepEqual(first.usage, { input: 15, cached: 5, output: 3 });
    assert.deepEqual(second.usage, { input: 20, output: 4 });

    assert.deepEqual(first.content.map((p) => p.type), ['reasoning', 'text', 'tool_call', 'tool_call']);
    assert.equal(first.content[0].text, 'first thought');
    assert.equal(first.content[1].text, 'first reply');
    assert.deepEqual(first.content[2].result, { at: '2026-12-01T10:00:05.000Z', content: 'contents of a' });
    assert.deepEqual(first.content[3].result, { content: 'contents of b' });

    assert.deepEqual(second.content.map((p) => p.type), ['reasoning', 'text', 'tool_call']);
    assert.equal(second.content[0].text, 'second thought');
    assert.equal(second.content[1].text, 'second reply');
    assert.deepEqual(second.content[2].result, { at: '2026-12-01T10:00:08.000Z', content: 'contents of c' });
    assert.deepEqual(validateUsf(usf, { verifyTurnIds: true }), []);
  };

  test(`${source} keeps one PLANNER_RESPONSE's parts and usage together and stamps results at return events`, () => {
    const rootDir = makeTempDir(`obelisk-${source}-parts-`);
    const convId = '0b0b0b0b-2222-4333-8444-555555555555';
    const path = writeRawSteps(rootDir, convId, multiPartSteps());
    const provider = createProvider({ rootDir });

    // Standalone path used by `trace convert --profile local`.
    const [standaloneUnit] = provider.discoverStandalone(path);
    const standaloneRecords = [...provider.parse(standaloneUnit, null)];
    assertHarnessConformance(standaloneRecords);
    assertGroupedUsf(assembleUsf(standaloneRecords).sessions[0].session);

    // Session detail API shape stays unchanged: internal tool_result.timestamp is not exposed.
    const detail = assembleSessionDetail(standaloneRecords);
    const results = detail.messages.flatMap((m) => (m.tool_calls ?? []).map((tc) => tc.result).filter(Boolean));
    assert.equal(results.length, 3);
    assert.ok(results.every((r) => !('timestamp' in r)));

    // Indexed external session export re-parses losslessly and agrees.
    const db = new DatabaseSync(':memory:');
    db.exec(INDEX_SCHEMA);
    runIndex(db, [provider]);
    const selected = selectIndexedSessions(db, { sessionIds: [`${source}:${convId}`] });
    const [env] = exportIndexedSessionsAsUsf(db, selected, { providerRegistry: createProviderRegistry([provider]) });
    assertGroupedUsf(env.session);
    db.close();
  });

  test(`${source} v2 marker replay refreshes existing self-contained USF turns and retains deleted-source sessions`, () => {
    const rootDir = makeTempDir(`obelisk-${source}-sc-marker-`);
    const liveConvId = '0b0b0b0b-2222-4333-8444-666666666666';
    const goneConvId = '0b0b0b0b-2222-4333-8444-777777777777';
    const livePath = writeRawSteps(rootDir, liveConvId, multiPartSteps());
    const goneFile = writeTranscript(rootDir, goneConvId, 'Keep me cached');
    const db = new DatabaseSync(':memory:');
    db.exec(INDEX_SCHEMA);

    const provider = createProvider({ rootDir });
    // Reconstruct the pre-fix self-contained store: v1 marker, split assistants, carrier-time results.
    const legacyProvider = {
      ...provider,
      indexVersionMarker: legacyMarker,
      *parse(unit, cursor) {
        const inner = provider.parse(unit, cursor);
        for (let step = inner.next(); ; step = inner.next()) {
          if (step.done) return step.value;
          const r = step.value;
          if (r.kind === 'message') delete r.call_id;
          if (r.kind === 'tool_result') delete r.timestamp;
          yield r;
        }
      },
    };

    runIndex(db, [legacyProvider], { sessionStorageMode: 'self-contained' });
    const liveId = `${source}:${liveConvId}`;
    const goneId = `${source}:${goneConvId}`;
    assert.equal(getSessionStorageMode(db, liveId), 'self-contained');
    const exportOne = (sessionId) => exportIndexedSessionsAsUsf(
      db, selectIndexedSessions(db, { sessionIds: [sessionId] }), { providerRegistry: createProviderRegistry([provider]) },
    )[0].session;
    const legacyUsf = exportOne(liveId);
    const legacyAssistants = legacyUsf.turns.flatMap((t) => t.items).filter((i) => i.type === 'assistant');
    assert.equal(legacyAssistants.length, 6);
    const legacyCall = legacyAssistants.flatMap((a) => Array.isArray(a.content) ? a.content : []).find((p) => p.type === 'tool_call');
    assert.equal(legacyCall.result.at, '2026-12-01T10:00:02.000Z');

    const retained = exportOne(goneId);
    rmSync(goneFile);
    // Global mode switched back to external: pre-existing self-contained sessions still refresh self-contained.
    const upgradePlan = runIndex(db, [provider], { sessionStorageMode: 'external' });
    assert.equal(upgradePlan.items.length, 1);
    assert.equal(upgradePlan.pendingMarkers.get(source), v2Marker);
    assert.equal(getSessionStorageMode(db, liveId), 'self-contained');
    assertGroupedUsf(exportOne(liveId));

    const transcriptRow = db.prepare('SELECT replay_required FROM index_state WHERE jsonl_path = ?').get(livePath);
    assert.equal(transcriptRow.replay_required, 0);
    assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(v2Marker));

    // Deleted-source self-contained session survived the marker replay untouched.
    assert.equal(getSessionStorageMode(db, goneId), 'self-contained');
    assert.deepEqual(exportOne(goneId), retained);

    // Next incremental refresh is idle once replay converges.
    assert.equal(runIndex(db, [provider]).items.length, 0);
    db.close();
  });
}

test('Antigravity preserves cache_read_tokens as cached_tokens through USF export and handles edge cases', () => {
  const rootDir = makeTempDir('obelisk-ag-cache-tokens-');
  const convId = '0c0c0c0c-1111-4222-8333-444444444444';
  const logsDir = join(rootDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const lines = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nCheck cache accounting\n</USER_REQUEST>' },
    // Explicit 0 cache read (cold first step): cached_tokens must stay 0 so cache reporting is known.
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:01Z', model: 'gemini-4-neon-xhigh', input_tokens: 200, cache_read_tokens: 0, output_tokens: 10, content: 'Cold start.' },
    // Normal cache hit: input_tokens = uncached + cached, cached_tokens = cache_read_tokens.
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02Z', model: 'gemini-4-neon-xhigh', input_tokens: 30, cache_read_tokens: 270, output_tokens: 15, thinking: 'Cached thought.', content: 'Warm step.' },
    // Omitted input_tokens with valid cache_read_tokens: total input promotes from cache_read_tokens.
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:03Z', model: 'gemini-4-neon-xhigh', cache_read_tokens: 500, output_tokens: 12, content: 'Full cache.' },
    // Absent cache_read_tokens: cached_tokens must be omitted.
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:04Z', model: 'gemini-4-neon-xhigh', input_tokens: 40, output_tokens: 8, content: 'No cache field.' },
    // Malformed negative cache_read_tokens: ignored without reducing input_tokens.
    { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:05Z', model: 'gemini-4-neon-xhigh', input_tokens: 50, cache_read_tokens: -10, output_tokens: 6, content: 'Bad cache.' },
  ];
  writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');

  const provider = createAntigravityProvider({ rootDir });
  const [unit] = provider.discover({ lastCursor: () => null });
  const records = [...provider.parse(unit, null)];
  assertHarnessConformance(records);

  const byText = (prefix) => records.find((r) => r.kind === 'message' && typeof r.text === 'string' && r.text.startsWith(prefix));
  assert.deepEqual(
    [byText('Cold start.').input_tokens, byText('Cold start.').cached_tokens, byText('Cold start.').output_tokens],
    [200, 0, 10],
  );
  assert.deepEqual(
    [byText('Cached thought.').input_tokens, byText('Cached thought.').cached_tokens, byText('Cached thought.').output_tokens],
    [300, 270, 15],
  );
  assert.equal(byText('Warm step.').cached_tokens, undefined, 'sibling part of the same step does not duplicate cached_tokens');
  assert.deepEqual(
    [byText('Full cache.').input_tokens, byText('Full cache.').cached_tokens, byText('Full cache.').output_tokens],
    [500, 500, 12],
  );
  assert.deepEqual(
    [byText('No cache field.').input_tokens, byText('No cache field.').cached_tokens, byText('No cache field.').output_tokens],
    [40, undefined, 8],
  );
  assert.deepEqual(
    [byText('Bad cache.').input_tokens, byText('Bad cache.').cached_tokens, byText('Bad cache.').output_tokens],
    [50, undefined, 6],
  );

  // Verify end-to-end USF export (the exact path obelisk trace view uses).
  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);
  const registry = createProviderRegistry([provider]);
  runIndex(db, [provider]);
  const selected = selectIndexedSessions(db, { sessionIds: [antigravitySessionId(convId)] });
  const [usfEnv] = exportIndexedSessionsAsUsf(db, selected, { providerRegistry: registry });
  const usages = usfEnv.session.turns.flatMap((t) => t.items).filter((it) => 'usage' in it && it.usage).map((it) => it.usage);
  assert.deepEqual(usages, [
    { input: 200, cached: 0, output: 10 },
    { input: 300, cached: 270, output: 15 },
    { input: 500, cached: 500, output: 12 },
    { input: 40, output: 8 },
    { input: 50, output: 6 },
  ]);
  db.close();
});

test('Antigravity extracts file_path for TargetFile, file_path, and single-file edits arrays', () => {
  const rootDir = makeTempDir('obelisk-ag-file-paths-');
  const convId = 'eeeeeeee-1111-4222-8333-444444444444';
  const transcript = join(rootDir, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, [
    {
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nEdit files\n</USER_REQUEST>',
    },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-01T10:00:01Z', content: 'Applying edits.',
      tool_calls: [
        { name: 'replace_file_content', args: { TargetFile: '"/repo/./target.ts"' } },
        { name: 'write_to_file', args: { TargetFile: '"D:\\\\repo\\\\created.py"' } },
        { name: 'edit_file', args: { file_path: '"/repo/snake.ts"' } },
        { name: 'edit_file', args: { Path: '"/repo/with-edits.ts"', edits: JSON.stringify([{ old_text: 'a', new_text: 'b' }]) } },
        { name: 'batch_apply_edits', args: { cwd: '"/repo"', edits: JSON.stringify([{ path: 'src/single.ts', hunks: [] }]) } },
        { name: 'batch_apply_edits', args: { cwd: '"/repo"', edits: JSON.stringify([{ path: 'src/a.ts' }, { path: 'src/b.ts' }]) } },
        { name: 'batch_apply_edits', args: { cwd: '"/repo"', TargetFile: '"/repo/src/a.ts"', edits: JSON.stringify([{ path: 'src/a.ts' }, { path: 'src/b.ts' }]) } },
        { name: 'replace_file_content', args: { TargetFile: '"   "' } },
        { name: 'unrelated_mcp_deploy', args: { file_path: '"/repo/ignored.ts"', edits: JSON.stringify([{ path: '/repo/ignored.ts' }]) } },
      ],
    },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const db = new DatabaseSync(':memory:');
  db.exec(INDEX_SCHEMA);
  const provider = createAntigravityProvider({ rootDir });
  runIndex(db, [provider]);

  const rows = db.prepare('SELECT name, file_path FROM tool_calls ORDER BY id').all();
  assert.deepEqual(rows.map(r => [r.name, r.file_path]), [
    ['replace_file_content', '/repo/target.ts'],
    ['write_to_file', 'D:\\repo\\created.py'],
    ['edit_file', '/repo/snake.ts'],
    ['edit_file', '/repo/with-edits.ts'],
    ['batch_apply_edits', '/repo/src/single.ts'],
    ['batch_apply_edits', null],
    ['batch_apply_edits', null],
    ['replace_file_content', null],
    ['unrelated_mcp_deploy', null],
  ]);
  db.close();
});
