// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The desktop app shares the step-log parser with the CLI provider, whose
// tests cover parsing in depth. These tests cover what differs: the data root,
// the source identity, and summary-database locks on the desktop root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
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
import { createQueryApi } from '../packages/core/src/query.ts';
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

function runIndex(db, providers) {
  const plan = createProviderIndexPlan(db, createProviderRegistry(providers), {});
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

test('antigravity-cli keeps the cursor and marker it persisted before the parser was shared', () => {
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
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)').run('__antigravity_cli_canonical_transcript_v1__', Date.now());
  assert.equal(runIndex(db, [provider]).items.length, 0);

  // Fresh indexing preserves the legacy 7-part prefix + marker and appends only the prefix proof suffix.
  const freshDb = new DatabaseSync(':memory:');
  freshDb.exec(INDEX_SCHEMA);
  runIndex(freshDb, [provider]);
  const storedCursor = freshDb.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(transcript).cursor;
  assert.ok(storedCursor.startsWith(`${legacyCursor}:`), `expected legacy 7-part prefix, got ${storedCursor}`);
  assert.ok(freshDb.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get('__antigravity_cli_canonical_transcript_v1__'));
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
