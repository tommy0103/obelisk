// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The desktop app shares the step-log parser with the CLI provider, whose
// tests cover parsing in depth. These tests cover what differs: the data root,
// the source identity, and summary-database locks on the desktop root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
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
  runIndex(db, [provider]);
  assert.equal(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(transcript).cursor, legacyCursor);
  assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get('__antigravity_cli_canonical_transcript_v1__'));
  assert.equal(runIndex(db, [provider]).items.length, 0);
  db.close();
});
